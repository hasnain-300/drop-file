FROM oven/bun:alpine

WORKDIR /app

# Install dependencies (supports modern bun.lock v2 without frozen mismatch)
COPY package.json bun.lock* ./
RUN bun install

# Copy project source code
COPY . .

# Build Vite production assets
RUN bun run build

# Configure runtime environment
ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# Start unified Express + WebRTC WebSocket server
CMD ["bun", "run", "server.ts"]
