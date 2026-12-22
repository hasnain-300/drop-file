import express from "express";
import { createServer as createViteServer } from "vite";
import { WebSocketServer, WebSocket } from "ws";
import http from "http";
import path from "path";

async function startServer() {
  const app = express();
  const server = http.createServer(app);
  // Support both CLI flag (--port <number>) and environment variable (PORT)
  let PORT = 3000;
  const portArgIndex = process.argv.indexOf("--port");
  if (portArgIndex !== -1 && process.argv[portArgIndex + 1]) {
    PORT = parseInt(process.argv[portArgIndex + 1], 10);
  } else if (process.env.PORT) {
    PORT = parseInt(process.env.PORT, 10);
  }

  // Enable reverse-proxy trust for accurate client IP resolution on Render, Railway, Fly.io, Cloud Run
  app.set("trust proxy", 1);

  // Security Hardening: Disable x-powered-by banner
  app.disable("x-powered-by");

  // Standard Security Headers:
  // Note: We deliberately do NOT set "X-Frame-Options: SAMEORIGIN" or restrictive "frame-ancestors"
  // so the application can render seamlessly inside the AI Studio preview iframe as well as stand-alone.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-XSS-Protection", "1; mode=block");
    res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
    next();
  });

  // Limit body parser size to 1MB to guard against payload DoS
  app.use(express.json({ limit: "1mb" }));

  // In-memory sliding-window rate limiter for sensitive API routes
  const ipRateMap = new Map<string, { count: number; resetTime: number }>();
  function checkRateLimit(ip: string, limit = 60, windowMs = 60000): boolean {
    const now = Date.now();
    const entry = ipRateMap.get(ip);
    if (!entry || now > entry.resetTime) {
      ipRateMap.set(ip, { count: 1, resetTime: now + windowMs });
      return true;
    }
    if (entry.count >= limit) {
      return false;
    }
    entry.count++;
    return true;
  }

  // Periodic rate-limiter cleanup every 5 minutes
  const rateLimitCleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [ip, data] of ipRateMap.entries()) {
      if (now > data.resetTime) ipRateMap.delete(ip);
    }
  }, 300000);

  // Per-IP WebSocket connection throttle (generous for shared Wi-Fi / phone hotspot NAT where multiple devices share 1 public IP)
  const ipConnections = new Map<string, number>();
  const MAX_CONNECTIONS_PER_IP = 40;

  // WebSocket Server for Signaling with frame limits
  const wss = new WebSocketServer({ 
    server,
    maxPayload: 8 * 1024 * 1024 // 8MB maximum frame size
  });

  // Dead connection pruning heartbeat every 30 seconds
  const heartbeatInterval = setInterval(() => {
    wss.clients.forEach((client: any) => {
      if (client.isAlive === false) {
        return client.terminate();
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch (e) {}
    });
  }, 30000);

  wss.on("close", () => {
    clearInterval(heartbeatInterval);
    clearInterval(rateLimitCleanupInterval);
  });

  const rooms = new Map<string, Set<WebSocket>>();

  wss.on("connection", (ws: any, req) => {
    // Track connection health
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });

    const rawIp = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown";
    const clientIp = String(rawIp).split(",")[0].trim().slice(0, 64);

    const currentIpCount = ipConnections.get(clientIp) || 0;
    if (currentIpCount >= MAX_CONNECTIONS_PER_IP) {
      try {
        ws.send(JSON.stringify({ type: "error", message: "Too many connections from your IP address." }));
        ws.close(1008, "Connection limit exceeded");
      } catch (e) {}
      return;
    }
    ipConnections.set(clientIp, currentIpCount + 1);

    let currentRoom: string | null = null;

    ws.on("message", (message: any, isBinary: boolean) => {
      // Any traffic from the client confirms the socket is alive (protects against proxies dropping WS control pings)
      ws.isAlive = true;

      // 1. Relay binary data directly (only if client is an authenticated member of currentRoom)
      if (isBinary) {
        if (currentRoom && rooms.has(currentRoom) && rooms.get(currentRoom)!.has(ws)) {
          rooms.get(currentRoom)!.forEach((client) => {
            if (client !== ws && client.readyState === WebSocket.OPEN) {
              try {
                client.send(message, { binary: true });
              } catch (e) {}
            }
          });
        }
        return;
      }

      // 2. Text JSON messages
      try {
        const text = message.toString();
        // Prevent parsing excessively huge text payloads
        if (text.length > 512 * 1024) return;
        const data = JSON.parse(text);
        const { type, room, payload } = data;
        const cleanRoom = typeof room === "string" ? room.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) : null;

        if (type === "join") {
          if (!cleanRoom) {
            ws.send(JSON.stringify({ type: "error", message: "Invalid room identifier." }));
            return;
          }

          // If switching from a different room, cleanly leave the previous room first
          if (currentRoom && currentRoom !== cleanRoom && rooms.has(currentRoom)) {
            const oldClients = rooms.get(currentRoom)!;
            oldClients.delete(ws);
            if (oldClients.size === 0) {
              rooms.delete(currentRoom);
            } else {
              oldClients.forEach((client) => {
                if (client.readyState === WebSocket.OPEN) {
                  client.send(JSON.stringify({ type: "peer-left" }));
                }
              });
            }
          }

          currentRoom = cleanRoom;
          if (!rooms.has(cleanRoom)) {
            rooms.set(cleanRoom, new Set());
          }
          
          const roomClients = rooms.get(cleanRoom)!;

          // Cleanup any dead/closed sockets first
          for (const client of roomClients) {
            if (client.readyState !== WebSocket.OPEN) {
              roomClients.delete(client);
            }
          }

          // If this socket was already in room, avoid duplicate count
          roomClients.add(ws);

          // Prevent more than 2 active peers in a room
          if (roomClients.size > 2) {
            ws.send(JSON.stringify({ type: "error", message: "Room is full. Please try a different code." }));
            roomClients.delete(ws);
            currentRoom = null;
            return;
          }
          
          // Notify other peer in the room
          roomClients.forEach((client) => {
            if (client !== ws && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: "peer-joined" }));
            }
          });

          // Also notify joining peer if partner is already present
          if (roomClients.size > 1) {
            ws.send(JSON.stringify({ type: "peer-joined" }));
          }
        } else if (type === "ws-ping") {
          ws.send(JSON.stringify({ type: "ws-pong" }));
        } else if (type === "signal") {
          // Strictly verify client has joined this room to prevent spoofing
          if (!currentRoom || !rooms.has(currentRoom) || !rooms.get(currentRoom)!.has(ws)) {
            ws.send(JSON.stringify({ type: "error", message: "Unauthorized: You must join the room before sending signals." }));
            return;
          }
          rooms.get(currentRoom)!.forEach((client) => {
            if (client !== ws && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: "signal", payload }));
            }
          });
        } else if (type === "relay-data") {
          // Strictly verify client has joined this room to prevent relay hijacking
          if (!currentRoom || !rooms.has(currentRoom) || !rooms.get(currentRoom)!.has(ws)) {
            ws.send(JSON.stringify({ type: "error", message: "Unauthorized: You must join the room before relaying data." }));
            return;
          }
          rooms.get(currentRoom)!.forEach((client) => {
            if (client !== ws && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: "relay-data", payload }));
            }
          });
        } else if (type === "leave") {
          if (currentRoom && rooms.has(currentRoom)) {
            const roomClients = rooms.get(currentRoom)!;
            roomClients.delete(ws);
            if (roomClients.size === 0) {
              rooms.delete(currentRoom);
            } else {
              roomClients.forEach((client) => {
                if (client.readyState === WebSocket.OPEN) {
                  client.send(JSON.stringify({ type: "peer-left" }));
                }
              });
            }
            currentRoom = null;
          }
        }
      } catch (err) {
        console.error("WS message error", err);
      }
    });

    ws.on("close", () => {
      const count = ipConnections.get(clientIp) || 1;
      if (count <= 1) {
        ipConnections.delete(clientIp);
      } else {
        ipConnections.set(clientIp, count - 1);
      }

      if (currentRoom && rooms.has(currentRoom)) {
        const roomClients = rooms.get(currentRoom)!;
        roomClients.delete(ws);
        if (roomClients.size === 0) {
          rooms.delete(currentRoom);
        } else {
          roomClients.forEach((client) => {
            if (client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: "peer-left" }));
            }
          });
        }
      }
    });
  });

  const installedIps = new Set<string>();

  interface HotspotSignal {
    roomId: string;
    ssid: string;
    timestamp: number;
    senderDeviceId?: string;
  }
  let activeHotspotSignal: HotspotSignal | null = null;

  // API routes with rate limiting and strict validation
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/hotspot/active", (req, res) => {
    // If signal is older than 2 hours, auto-expire
    if (activeHotspotSignal && Date.now() - activeHotspotSignal.timestamp > 2 * 60 * 60 * 1000) {
      activeHotspotSignal = null;
    }
    res.json({ active: !!activeHotspotSignal, signal: activeHotspotSignal });
  });

  app.post("/api/hotspot/broadcast", (req, res) => {
    const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const ip = String(rawIp).split(',')[0].trim().slice(0, 64);
    if (!checkRateLimit(ip, 60, 60000)) {
      res.setHeader("Retry-After", "30");
      return res.status(429).json({ error: "Too many requests. Please slow down." });
    }

    const { roomId, ssid, senderDeviceId } = req.body || {};
    const cleanRoomId = typeof roomId === "string" ? roomId.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) : "";
    if (!cleanRoomId) {
      return res.status(400).json({ error: "Valid roomId is required (alphanumeric, max 32 chars)" });
    }

    const cleanSsid = typeof ssid === "string" 
      ? ssid.trim().replace(/[^\w\s-]/gi, "").slice(0, 48)
      : `FastShare-Direct-${cleanRoomId}`;

    const cleanSenderDeviceId = typeof senderDeviceId === "string" 
      ? senderDeviceId.trim().slice(0, 64) 
      : undefined;

    activeHotspotSignal = {
      roomId: cleanRoomId,
      ssid: cleanSsid,
      timestamp: Date.now(),
      senderDeviceId: cleanSenderDeviceId,
    };
    
    // Notify all connected clients via WebSocket
    const broadcastMsg = JSON.stringify({
      type: "hotspot-signal-broadcast",
      signal: activeHotspotSignal,
    });
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(broadcastMsg);
      }
    });

    res.json({ success: true, signal: activeHotspotSignal });
  });

  app.post("/api/hotspot/stop", (req, res) => {
    const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const ip = String(rawIp).split(',')[0].trim().slice(0, 64);
    if (!checkRateLimit(ip, 60, 60000)) {
      res.setHeader("Retry-After", "30");
      return res.status(429).json({ error: "Too many requests. Please slow down." });
    }

    activeHotspotSignal = null;
    const stopMsg = JSON.stringify({ type: "hotspot-signal-stopped" });
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(stopMsg);
      }
    });
    res.json({ success: true });
  });

  app.get("/api/installation-status", (req, res) => {
    const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const ip = String(rawIp).split(',')[0].trim().slice(0, 64);
    res.json({ isInstalled: installedIps.has(ip), ip });
  });

  app.post("/api/mark-installed", (req, res) => {
    const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const ip = String(rawIp).split(',')[0].trim().slice(0, 64);
    if (!checkRateLimit(ip, 60, 60000)) {
      res.setHeader("Retry-After", "30");
      return res.status(429).json({ error: "Too many requests. Please slow down." });
    }

    if (ip) {
      // Memory protection: limit set size to 1,000 entries
      if (installedIps.size >= 1000) {
        const first = installedIps.values().next().value;
        if (first) installedIps.delete(first);
      }
      installedIps.add(ip);
    }
    res.json({ success: true, ip });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
