# Security Summary

**Reviewed Files**: 8
**Issues Resolved**: 4

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Unauthorized Signal Injection | `server.ts` | 99 | A connected client could broadcast WebRTC signals or relay data to arbitrary rooms without joining them. | High | Fixed | Enforced room membership checks (`rooms.get(currentRoom)?.has(ws)`) before allowing signal or relay packets. |
| Connection & Request Throttling | `server.ts` | 32, 173 | Unrestricted concurrent WebSocket connections and API calls per IP could allow denial of service (DoS). | Medium | Fixed | Added per-IP connection limits (max 15 concurrent) and sliding-window API rate limiting (max 20-30 req/min). |
| Vulnerable Dependencies | `package.json` | 33, 35 | Outdated versions of `ws`, `uuid`, and `react-router-dom` had known advisory alerts. | Medium | Fixed | Upgraded `ws` to 8.23.4, `uuid` to 13.0.2, and `react-router-dom` to 7.18.8, and removed unused `@google/genai`. |
| Missing CSP & Security Headers | `server.ts` | 16 | Missing Content-Security-Policy (CSP), Strict-Transport-Security (HSTS), and Permissions-Policy headers. | Low | Fixed | Implemented strict CSP, HSTS, and sensor permission policies in HTTP headers. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| End-to-End Encryption | `src/lib/crypto.ts` | Uses AES-GCM 256-bit with unique cryptographically random 12-byte IV per chunk and PBKDF2 (100,000 iterations). |
| Path Traversal Defense | `src/webrtc/fileReceiver.ts` | File names are sanitized (`/[^a-z0-9._-]/gi`) before writing to browser storage (OPFS). |
| No Hardcoded Secrets | Entire Codebase | Audited all source files; zero private keys or secrets are hardcoded; all configuration uses environment variables. |
| Payload Exhaustion Guard | `server.ts` | WebSocket frame size capped at 8MB, JSON text parsing capped at 512KB, and HTTP body limited to 1MB. |

## PoC Verification

### Unauthorized Signal Injection in Rooms

#### Summary
| Field | Value |
|---|---|
| Issue Type | Broken Access Control / Room Signal Spoofing |
| Impact | High |
| Affected File | `server.ts:99` |
| Test Scenario | Client sends `{ type: "signal", room: "victim-room", payload: {...} }` without calling `{ type: "join" }` |

#### How It Was Fixed
Enforced that the socket must have successfully performed a room join and exist in `rooms.get(currentRoom)` before any signal or relay message is forwarded.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Unjoined client sends `{ type: "signal", payload: ... }` | Message arrives in `ws.on("message")` |
| 2 | Reaches safeguard check `!currentRoom || !rooms.has(currentRoom) || !rooms.get(currentRoom)!.has(ws)` | Membership validation fails |
| 3 | Server sends error message and terminates processing | **Target room receives nothing (Handled Safely)** |

#### Conclusion
**Fix Verified** - Cross-room signaling and relay spoofing are completely blocked.
