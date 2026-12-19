import { expect, open, test } from "nsh/test";
import {
  buildPairingUrl,
  classifyEndpointKind,
  normalizeHostBaseUrl,
  parsePairingInput,
  toWebSocketUrl,
} from "../src/sync/protocol";
import { encodeQrMatrix, qrMatrixToSvgUri } from "../src/sync/qr";

const MOCK_URL = "http://127.0.0.1:17431";
const MOCK_TOKEN = "nsp-mobile-test-token-2026";

test("sync protocol normalizes Tailscale IP, MagicDNS, LAN, HTTPS, and pairing deep links", () => {
  expect(normalizeHostBaseUrl("100.85.199.16")).toBe("http://100.85.199.16:7420");
  expect(normalizeHostBaseUrl("100.85.199.16:8420")).toBe("http://100.85.199.16:8420");
  expect(normalizeHostBaseUrl("spike.tail1234.ts.net")).toBe("https://spike.tail1234.ts.net");
  expect(normalizeHostBaseUrl("https://nsp.example.com/")).toBe("https://nsp.example.com");
  expect(toWebSocketUrl("http://100.85.199.16:7420")).toBe("ws://100.85.199.16:7420/ws");
  expect(toWebSocketUrl("https://spike.tail1234.ts.net")).toBe("wss://spike.tail1234.ts.net/ws");

  expect(classifyEndpointKind("http://100.85.199.16:7420")).toBe("tailscale");
  expect(classifyEndpointKind("https://spike.tail1234.ts.net")).toBe("tailscale");
  expect(classifyEndpointKind("http://192.168.1.25:7420")).toBe("lan");
  expect(classifyEndpointKind("https://nsp.company.com")).toBe("https");

  const link = buildPairingUrl({
    url: "http://100.85.199.16:7420",
    fallbackUrls: ["http://192.168.1.25:7420"],
    token: "tok-abc-1234567890",
    name: "Spike MacBook",
  });
  expect(link.startsWith("nsp://connect?")).toBe(true);
  const parsed = parsePairingInput(link);
  expect(parsed).toEqual({
    url: "http://100.85.199.16:7420",
    token: "tok-abc-1234567890",
    name: "Spike MacBook",
    fallbackUrls: ["http://192.168.1.25:7420"],
  });

  // QR matrix & crisp SVG output
  const matrix = encodeQrMatrix(link);
  expect(matrix).not.toBeNull();
  expect(matrix!.size).toBeGreaterThanOrEqual(25);
  const svgUri = qrMatrixToSvgUri(matrix);
  expect(svgUri?.startsWith("data:image/svg+xml,")).toBe(true);
});

test("renders onboarding, bottom tabs (Bot / Sessions / Settings), and switches Chinese & English live", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 393,
    height: 852,
    safeArea: { top: 54, bottom: 34, left: 0, right: 0 },
  });

  // Starts on Sessions tab with Warm Craft onboarding card when unconfigured
  await app.waitFor("id:mobile-sessions-tab", { timeout: 3000 });
  await app.waitFor("id:mobile-disconnected-state", { timeout: 3000 });
  await app.waitFor("text:Connect to your NSP Desktop", { timeout: 3000 });

  // Switch between Bot, Sessions, Settings via bottom tab bar
  await app.press("id:mobile-tab-bot");
  await app.waitFor("id:mobile-bot-tab", { timeout: 3000 });

  await app.press("id:mobile-tab-settings");
  await app.waitFor("id:mobile-settings-tab", { timeout: 3000 });
  await app.waitFor("text:DESKTOP HOSTS (TAILSCALE / REMOTE)", { timeout: 3000 });

  // Live switch to Chinese (中文)
  await app.press("id:mobile-lang-zh");
  await app.waitFor("text:设置", { timeout: 3000 });
  await app.waitFor("text:配对主机", { timeout: 3000 });

  // Switch back to Sessions tab in Chinese
  await app.press("id:mobile-tab-sessions");
  await app.waitFor("text:会话", { timeout: 3000 });

  // Switch back to English
  await app.press("id:mobile-tab-settings");
  await app.press("id:mobile-lang-en");
  await app.waitFor("text:Settings", { timeout: 3000 });
});

test("pairs via nsp:// deep link, syncs live Sessions & Bot, answers ask_user_question, and chats end-to-end", async () => {
  const pairingLink = buildPairingUrl({
    url: MOCK_URL,
    token: MOCK_TOKEN,
    name: "Spike MacBook",
  });

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 393,
    height: 852,
    network: "live",
    safeArea: { top: 54, bottom: 34, left: 0, right: 0 },
  });

  await app.waitFor("id:mobile-disconnected-state", { timeout: 3000 });

  // Pair via nsp:// deep link (identical to scanning Desktop's QR code with iOS/Android Camera)
  await app.openWithUrl(pairingLink);

  // Connected to Desktop host: Sessions-first list loads with pinned approval/running cards
  await app.waitFor("text:Mobile Sync Architecture", { timeout: 5000 });
  await app.waitFor("text:Needs input", { timeout: 3000 });
  await app.waitFor("text:API Rate Limit Audit", { timeout: 3000 });
  await app.waitFor("text:Running", { timeout: 3000 });

  // Switch between Recent and Projects views
  await app.press("id:mobile-sessions-mode-projects");
  await app.waitFor("text:feat/mobile-api", { timeout: 3000 });
  await app.press("id:mobile-sessions-mode-recent");

  // Open the active session into MobileChatView -> tab bar hides cleanly
  await app.press("id:mobile-session-card-sess-live-1");
  await app.waitFor("id:mobile-chat-view", { timeout: 3000 });
  await app.waitFor("id:mobile-extension-prompt-card", { timeout: 3000 });
  await app.waitFor("text:Which deployment target should we build first?", { timeout: 3000 });

  // Answer Pi's ask_user_question prompt directly from mobile!
  await app.press("text:Both iOS & Android");
  await app.waitFor("text:Confirmed selection: Both iOS & Android", { timeout: 4000 });

  // Send a prompt from Mobile chat and verify synced reply streams in
  await app.type("id:mobile-chat-composer-input", "Run iOS Simulator verification");
  await app.press("id:mobile-chat-send-btn");
  await app.waitFor("text:Synced Desktop reply for: Run iOS Simulator verification", { timeout: 4000 });

  // Navigate back to Sessions list
  await app.press("id:mobile-chat-back-btn");
  await app.waitFor("text:Mobile Sync Architecture", { timeout: 3000 });

  // Open Bot tab -> Timeline + send Bot message + toggle Schedule
  await app.press("id:mobile-tab-bot");
  await app.waitFor("text:Morning Brief", { timeout: 3000 });
  await app.type("id:mobile-bot-composer-input", "Check Tailscale status");
  await app.press("id:mobile-bot-send-btn");
  await app.waitFor("text:Bot received from mobile: Check Tailscale status", { timeout: 4000 });

  await app.press("id:mobile-bot-subtab-schedules");
  await app.waitFor("text:On", { timeout: 3000 });
  await app.press("text:On");
  await app.waitFor("text:Paused", { timeout: 3000 });
});
