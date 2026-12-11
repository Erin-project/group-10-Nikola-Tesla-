// node --watch main.js   (or: npm run dev)
import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import React from "react";
import { renderToString } from "react-dom/server";
import { respond, respondToNode, startConversation, createState } from "./teslaEngine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");
const CHATS_DIR = path.join(DATA_DIR, "chats");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const PORT = process.env.PORT || 3000;
const MAX_MESSAGE_LENGTH = 500;
const NODE_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const COOKIE_NAME = "tesla_session";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");

// Guest mode: in-memory only, never persisted beyond the current session.
let guestState = createState();
let guestMessages = [];


// Start each server run with a clean chat history
fs.writeFileSync(
  path.join(process.cwd(), "chat_history.json"),
  JSON.stringify([], null, 2),
  "utf8"
);


// TEMPORARY: one shared conversation state (name, rude-strike count, ended flag).
// Step 6 replaces this, and chat_history.json, with per-conversation storage.
let sessionState = createState();
let writeQueue = Promise.resolve();

const app = express();

app.use(cors());
app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.join(__dirname, "public")));

const GLOBAL_CSS = `
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; font-family: sans-serif; }
  #user-input:focus-visible,
  #send-btn:focus-visible,
  #new-chat-btn:focus-visible,
  #login-btn:focus-visible,
  #logout-btn:focus-visible,
  #login-username:focus-visible,
  #login-password:focus-visible,
  #login-submit-btn:focus-visible,
  #register-btn:focus-visible,
  .chip:focus-visible {
    outline: 3px solid #ffffff;
    outline-offset: 2px;
  }
  .chip:hover { background-color: rgba(24, 168, 197, 0.6); }
`;

function enqueueWrite(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

function ensureStorageDirs() {
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  if (!fs.existsSync(USERS_FILE)) {
    fs.writeFileSync(USERS_FILE, "[]", "utf-8");
  }
}

function loadUsersSafe() {
  ensureStorageDirs();
  try {
    const raw = fs.readFileSync(USERS_FILE, "utf-8").trim();
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    fs.writeFileSync(USERS_FILE, "[]", "utf-8");
    return [];
  }
}

function saveUsers(users) {
  ensureStorageDirs();
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), "utf-8");
}

function validatePassword(password) {
  // Password must be at least 6 characters long, include at least 1 number, and include at least 1 special character.
  const specialChar = /[!@#$%^&*(),.?":{}|<>]/;
  if (typeof password !== "string" || password.length < 6) {
    return "Password must be at least 6 characters long.";
  }
  if (!/\d/.test(password)) {
    return "Password must include at least 1 number.";
  }
  if (!specialChar.test(password)) {
    return "Password must include at least 1 special character.";
  }
  return null;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== "string" || !storedHash.includes(":")) return false;
  const [salt, originalHex] = storedHash.split(":");
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, "hex");
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

function signToken(payloadB64) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payloadB64).digest("base64url");
}

function createSessionCookieValue(userId) {
  const payload = Buffer.from(JSON.stringify({ userId, iat: Date.now() })).toString("base64url");
  const sig = signToken(payload);
  return `${payload}.${sig}`;
}

function verifySessionCookieValue(token) {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expectedSig = signToken(payload);
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8"));
    return typeof parsed.userId === "string" ? parsed.userId : null;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  });
  return out;
}

function setSessionCookie(res, userId) {
  const value = createSessionCookieValue(userId);
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 7}`
  );
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
  );
}

// Attach authenticated user if cookie is valid; otherwise leave req.user as null (guest mode).
app.use((req, res, next) => {
  req.user = null;
  const cookies = parseCookies(req);
  const userId = verifySessionCookieValue(cookies[COOKIE_NAME]);
  if (userId) {
    const users = loadUsersSafe();
    const found = users.find((u) => u.id === userId);
    if (found) {
      req.user = { id: found.id, username: found.username };
    }
  }
  next();
});

function botEntryFrom(result) {
  return {
    sender: "tesla",
    text: result.reply,
    nodeId: result.nodeId ?? null,
    followUps: Array.isArray(result.followUps) ? result.followUps : [],
    source: result.source ?? null
  };
}

function userChatPath(userId) {
  return path.join(CHATS_DIR, `${userId}.json`);
}

function loadUserChatSafe(userId) {
  ensureStorageDirs();
  const filePath = userChatPath(userId);
  if (!fs.existsSync(filePath)) {
    const start = startConversation();
    const initial = {
      state: start.state,
      messages: [botEntryFrom(start)]
    };
    fs.writeFileSync(filePath, JSON.stringify(initial, null, 2), "utf-8");
    return initial;
  }
  try {
    const raw = fs.readFileSync(filePath, "utf-8").trim();
    const parsed = JSON.parse(raw || "{}");
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const state = parsed.state && typeof parsed.state === "object" ? parsed.state : createState();
    if (messages.length === 0) {
      const start = startConversation();
      const fresh = { state: start.state, messages: [botEntryFrom(start)] };
      fs.writeFileSync(filePath, JSON.stringify(fresh, null, 2), "utf-8");
      return fresh;
    }
    return { state, messages };
  } catch {
    const start = startConversation();
    const fallback = { state: start.state, messages: [botEntryFrom(start)] };
    fs.writeFileSync(filePath, JSON.stringify(fallback, null, 2), "utf-8");
    return fallback;
  }
}

function saveUserChat(userId, state, messages) {
  ensureStorageDirs();
  fs.writeFileSync(
    userChatPath(userId),
    JSON.stringify({ state, messages }, null, 2),
    "utf-8"
  );
}

function ensureGuestChat() {
  if (guestMessages.length === 0) {
    const start = startConversation();
    guestState = start.state;
    guestMessages = [botEntryFrom(start)];
  }
  return { state: guestState, messages: guestMessages };
}

function disclaimerText() {
  return React.createElement("p", {
    style: {
      display: "flex",
      justifyContent: "center",
      alignItems: "center",
      minWidth: 0,
      height: "22px",
      margin: "0",
      padding: "22px",
      fontSize: "15px",
      fontFamily: "sans-serif",
      color: "#ffffff",
      backgroundColor: "rgba(10, 28, 58, 0.65)",
      border: "2px solid #29b6f6",
      borderRadius: "20px"
    }
  },
  "Disclaimer: This is a fictional representation of Nikola Tesla and may not reflect his actual views or personality."
  );
}

function TextBoxPage() {
  return React.createElement(
    "div",
    {
      id: "chat-page",
      style: {
        position: "relative",
        backgroundImage: "url('/background.png')",
        backgroundSize: "cover",
        backgroundPosition: "left bottom",
        backgroundRepeat: "no-repeat",
        minHeight: "100vh",
        margin: 0,
        padding: "20px",
        display: "flex",
        justifyContent: "flex-end",
        alignItems: "center"
      }
    },
    // Top bar
    React.createElement(
      "div",
      {
        style: {
          position: "absolute",
          top: "0",
          left: "0",
          width: "50%",
          height: "65px",
          backgroundColor: "rgba(10, 28, 58, 0.95)",
          borderBottom: "2px solid #29b6f6",
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: "10px",
          paddingRight: "20px"
        }
      },
      React.createElement("span", {
        id: "user-badge",
        style: {
          fontSize: "13px",
          color: "#9fe3ff"
        }
      }),
      React.createElement(
        "button",
        {
          id: "login-btn",
          type: "button",
          style: {
            padding: "7px 18px",
            backgroundColor: "#29b6f6",
            color: "white",
            border: "none",
            borderRadius: "5px",
            cursor: "pointer"
          }
        },
        "Login"
      ),
      React.createElement(
        "button",
        {
          id: "logout-btn",
          type: "button",
          style: {
            display: "none",
            padding: "7px 14px",
            backgroundColor: "rgba(24, 168, 197, 0.35)",
            color: "white",
            border: "1px solid #29b6f6",
            borderRadius: "5px",
            cursor: "pointer"
          }
        },
        "Logout"
      )
    ),
    React.createElement(
      "div",
      {
        style: {
          width: "50%",
          maxWidth: "780px",
          minWidth: "240px",
          height: "66vh",
          minHeight: "420px",
          padding: "20px",
          backgroundColor: "rgba(10, 28, 58, 0.65)",
          border: "2px solid #29b6f6",
          borderRadius: "20px",
          display: "flex",
          flexDirection: "column",
          gap: "12px"
        }
      },
      React.createElement(
        "div",
        {
          style: {
            display: "flex",
            justifyContent: "flex-end"
          }
        },
        React.createElement(
          "button",
          {
            id: "new-chat-btn",
            type: "button",
            style: {
              padding: "6px 14px",
              fontSize: "13px",
              fontFamily: "sans-serif",
              cursor: "pointer",
              color: "#ffffff",
              backgroundColor: "rgba(24, 168, 197, 0.35)",
              border: "1px solid #29b6f6",
              borderRadius: "14px"
            }
          },
          "New Conversation"
        )
      ),
      React.createElement("div", {
        id: "chat-history",
        role: "log",
        "aria-live": "polite",
        "aria-label": "Conversation with Nikola Tesla",
        style: {
          flex: 1,
          overflowY: "auto",
          overflowX: "hidden",
          display: "flex",
          flexDirection: "column",
          gap: "10px",
          paddingRight: "6px"
        }
      }),
      React.createElement(disclaimerText),
      React.createElement(
        "form",
        {
          id: "chat-form",
          style: {
            display: "flex",
            alignItems: "center",
            gap: "12px"
          }
        },
        React.createElement("input", {
          id: "user-input",
          type: "text",
          placeholder: "Type your message...",
          "aria-label": "Message Nikola Tesla",
          autoComplete: "off",
          maxLength: MAX_MESSAGE_LENGTH,
          style: {
            flex: 1,
            minWidth: 0,
            height: "48px",
            padding: "0 18px",
            fontSize: "15px",
            color: "#ffffff",
            backgroundColor: "rgba(10, 28, 58, 0.65)",
            border: "2px solid #29b6f6",
            borderRadius: "20px"
          }
        }),
        React.createElement(
          "button",
          {
            id: "send-btn",
            type: "submit",
            "aria-label": "Send message",
            style: {
              height: "48px",
              padding: "0 16px",
              fontSize: "15px",
              cursor: "pointer",
              color: "#fafafa",
              backgroundColor: "rgba(24, 168, 197, 0.72)",
              border: "2px solid #29b6f6",
              borderRadius: "22px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0
            }
          },
          "➤"
        ),
        
      ),
    ),
    React.createElement("script", {
      dangerouslySetInnerHTML: {
        __html: `
          const form = document.getElementById('chat-form');
          const input = document.getElementById('user-input');
          const historyBox = document.getElementById('chat-history');
          const newChatBtn = document.getElementById('new-chat-btn');
          const loginBtn = document.getElementById('login-btn');
          const logoutBtn = document.getElementById('logout-btn');
          const userBadge = document.getElementById('user-badge');
          let chipBox = null;

          function scrollToBottom() {
            historyBox.scrollTop = historyBox.scrollHeight;
          }

          function applyBackgroundFromStrikes(rudeStrikes) {
            const page = document.getElementById('chat-page');
            if (!page) return;
            if (rudeStrikes === 1) {
              page.style.backgroundImage = "url('/tesla_surprised.jpg')";
            } else if (rudeStrikes === 2) {
              page.style.backgroundImage = "url('/tesla_angry.jpg')";
            } else if (rudeStrikes >= 3) {
              page.style.backgroundImage = "url('/tesla_left.png')";
            } else {
              page.style.backgroundImage = "url('/background.png')";
            }
          }

          function showMessage(text, sender = 'user', source = null) {
            if (typeof text !== 'string' || !text.length) return;
            const msg = document.createElement('div');
            const isTesla = sender === 'tesla';

            msg.textContent = text;
            msg.style.alignSelf = isTesla ? 'flex-start' : 'flex-end';
            msg.style.maxWidth = '80%';
            msg.style.padding = '10px 14px';
            msg.style.borderRadius = '14px';
            msg.style.fontSize = '14px';
            msg.style.fontFamily = 'sans-serif';
            msg.style.lineHeight = '1.4';
            msg.style.color = '#ffffff';
            msg.style.backgroundColor = isTesla
              ? 'rgba(34, 62, 106, 0.85)'
              : 'rgba(24, 168, 197, 0.85)';
            msg.style.border = isTesla ? '1px solid #29b6f6' : 'none';
            msg.style.wordWrap = 'break-word';

            if (source && typeof source.url === 'string' && source.url.startsWith('https://')) {
              const link = document.createElement('a');
              link.href = source.url;
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
              const label = typeof source.title === 'string' && source.title.trim()
                ? source.title.trim()
                : source.url;
              link.textContent = 'Source: ' + label;
              link.style.display = 'block';
              link.style.marginTop = '6px';
              link.style.fontSize = '12px';
              link.style.color = '#9fe3ff';
              msg.appendChild(link);
            }

            historyBox.appendChild(msg);
            scrollToBottom();
          }

          function clearFollowUps() {
            if (chipBox) {
              chipBox.remove();
              chipBox = null;
            }
          }

          function showFollowUps(followUps) {
            clearFollowUps();
            if (!Array.isArray(followUps) || followUps.length === 0) return;

            chipBox = document.createElement('div');
            chipBox.style.display = 'flex';
            chipBox.style.flexWrap = 'wrap';
            chipBox.style.gap = '8px';
            chipBox.style.alignSelf = 'flex-start';

            followUps.forEach((f) => {
              if (!f || !f.id || !f.label) return;
              const chip = document.createElement('button');
              chip.type = 'button';
              chip.className = 'chip';
              chip.textContent = String(f.label);
              chip.style.padding = '6px 12px';
              chip.style.fontSize = '13px';
              chip.style.fontFamily = 'sans-serif';
              chip.style.cursor = 'pointer';
              chip.style.color = '#ffffff';
              chip.style.backgroundColor = 'rgba(24, 168, 197, 0.35)';
              chip.style.border = '1px solid #29b6f6';
              chip.style.borderRadius = '14px';
              chip.addEventListener('click', () => send({ nodeId: String(f.id) }, String(f.label)));
              chipBox.appendChild(chip);
            });

            if (chipBox.children.length > 0) {
              historyBox.appendChild(chipBox);
              scrollToBottom();
            } else {
              clearFollowUps();
            }
          }

          async function send(payload, displayText) {
            clearFollowUps();
            showMessage(displayText, 'user');

            try {
              const res = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
              });

              if (!res.ok) {
                const errorData = await res.json().catch(() => ({}));
                console.error('Server error:', res.status, errorData);
                showMessage(
                  errorData.error || 'The server could not process your message.',
                  'tesla'
                );
                return;
              }

              const data = await res.json();
              applyBackgroundFromStrikes(data.rudeStrikes ?? 0);

              if (data && data.reply) {
                showMessage(data.reply, 'tesla', data.source);
                showFollowUps(data.followUps);
              }
            } catch (err) {
              console.error('Fetch failed:', err);
              showMessage(
                'I am having difficulty responding at the moment. Please try again.',
                'tesla'
              );
            }
          }

          async function initPage() {
            try {
              const meRes = await fetch('/api/me');
              if (meRes.ok) {
                const me = await meRes.json();
                if (me && me.user) {
                  userBadge.textContent = 'Signed in as ' + me.user.username;
                  loginBtn.textContent = 'Account';
                  logoutBtn.style.display = 'inline-block';
                } else {
                  userBadge.textContent = 'Guest session (unsaved)';
                  loginBtn.textContent = 'Login';
                  logoutBtn.style.display = 'none';
                }
              }
            } catch (err) {
              console.error('Failed to check session:', err);
            }

            try {
              const res = await fetch('/api/history');
              if (!res.ok) throw new Error('History HTTP ' + res.status);
              const data = await res.json();
              const messages = Array.isArray(data) ? data : (data.messages || []);
              const rudeStrikes = Array.isArray(data) ? 0 : (data.rudeStrikes ?? 0);

              historyBox.innerHTML = '';
              chipBox = null;
              applyBackgroundFromStrikes(rudeStrikes);
              messages.forEach((m) => showMessage(m.text, m.sender || 'user', m.source));
              const last = messages[messages.length - 1];
              if (last && last.sender === 'tesla') showFollowUps(last.followUps);
              scrollToBottom();
            } catch (err) {
              console.error('Failed to load history:', err);
            }
          }

          initPage();

          if (loginBtn) {
            loginBtn.addEventListener('click', () => {
              window.location.href = '/login';
            });
          }

          if (logoutBtn) {
            logoutBtn.addEventListener('click', async () => {
              try {
                await fetch('/api/logout', { method: 'POST' });
                window.location.reload();
              } catch (err) {
                console.error('Logout failed:', err);
              }
            });
          }

          newChatBtn.addEventListener('click', async () => {
            try {
              const res = await fetch('/api/new-chat', { method: 'POST' });
              if (!res.ok) {
                console.error('New chat error:', res.status);
                return;
              }
              const data = await res.json();
              applyBackgroundFromStrikes(0);
              historyBox.innerHTML = '';
              chipBox = null;
              if (data && data.greeting) {
                showMessage(data.greeting, 'tesla');
                showFollowUps(data.followUps);
              }
            } catch (err) {
              console.error('New chat request failed:', err);
            }
          });

          form.addEventListener('submit', (e) => {
            e.preventDefault();
            const text = input.value.trim();
            if (!text) return;
            input.value = '';
            send({ message: text }, text);
          });
        `.replace(/<\//g, "<\\/")
      }
    })
  );
}

function LoginPage() {
  return React.createElement(
    "div",
    {
      style: {
        backgroundImage: "url('/login_background.png')",
        backgroundSize: "cover",
        backgroundPosition: "center",
        backgroundRepeat: "no-repeat",
        minHeight: "100vh",
        margin: 0,
        padding: "20px",
        display: "flex",
        justifyContent: "center",
        alignItems: "center"
      }
    },
    React.createElement(
      "div",
      {
        style: {
          width: "100%",
          maxWidth: "420px",
          padding: "28px",
          backgroundColor: "rgba(10, 28, 58, 0.82)",
          border: "2px solid #29b6f6",
          borderRadius: "20px",
          color: "#ffffff",
          display: "flex",
          flexDirection: "column",
          gap: "16px"
        }
      },
      React.createElement(
        "h1",
        {
          style: {
            margin: 0,
            fontSize: "24px",
            textAlign: "center"
          }
        },
        "Login"
      ),
      React.createElement(
        "form",
        {
          id: "login-form",
          style: {
            display: "flex",
            flexDirection: "column",
            gap: "14px"
          }
        },
        React.createElement(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "6px" } },
          React.createElement(
            "label",
            { htmlFor: "login-username", style: { fontSize: "14px" } },
            "Login"
          ),
          React.createElement("input", {
            id: "login-username",
            name: "login",
            type: "text",
            placeholder: "Enter username",
            autoComplete: "username",
            required: true,
            style: {
              height: "44px",
              padding: "0 14px",
              fontSize: "15px",
              color: "#ffffff",
              backgroundColor: "rgba(10, 28, 58, 0.75)",
              border: "2px solid #29b6f6",
              borderRadius: "12px"
            }
          })
        ),
        React.createElement(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "6px" } },
          React.createElement(
            "label",
            { htmlFor: "login-password", style: { fontSize: "14px" } },
            "Password"
          ),
          React.createElement("input", {
            id: "login-password",
            name: "password",
            type: "password",
            placeholder: "Min 6 chars & 1 number",
            autoComplete: "current-password",
            required: true,
            style: {
              height: "44px",
              padding: "0 14px",
              fontSize: "15px",
              color: "#ffffff",
              backgroundColor: "rgba(10, 28, 58, 0.75)",
              border: "2px solid #29b6f6",
              borderRadius: "12px"
            }
          })
        ),
        React.createElement(
          "div",
          {
            style: {
              display: "flex",
              gap: "10px",
              marginTop: "4px"
            }
          },
          React.createElement(
            "button",
            {
              id: "login-submit-btn",
              type: "submit",
              style: {
                flex: 1,
                height: "44px",
                fontSize: "15px",
                fontWeight: "bold",
                cursor: "pointer",
                color: "#ffffff",
                backgroundColor: "#29b6f6",
                border: "none",
                borderRadius: "12px"
              }
            },
            "Sign In"
          ),
          React.createElement(
            "button",
            {
              id: "register-btn",
              type: "button",
              style: {
                flex: 1,
                height: "44px",
                fontSize: "15px",
                fontWeight: "bold",
                cursor: "pointer",
                color: "#ffffff",
                backgroundColor: "rgba(24, 168, 197, 0.35)",
                border: "2px solid #29b6f6",
                borderRadius: "12px"
              }
            },
            "Create Account"
          )
        )
      ),
      React.createElement("div", {
        id: "login-status",
        role: "status",
        "aria-live": "polite",
        style: {
          minHeight: "20px",
          fontSize: "13px",
          color: "#9fe3ff",
          textAlign: "center"
        }
      }),
      React.createElement(
        "a",
        {
          href: "/",
          style: {
            textAlign: "center",
            fontSize: "13px",
            color: "#9fe3ff",
            textDecoration: "none"
          }
        },
        "← Back to Chat"
      )
    ),
    React.createElement("script", {
      dangerouslySetInnerHTML: {
        __html: `
          const loginForm = document.getElementById('login-form');
          const usernameInput = document.getElementById('login-username');
          const passwordInput = document.getElementById('login-password');
          const registerBtn = document.getElementById('register-btn');
          const statusBox = document.getElementById('login-status');

          function validateClient(username, password) {
            if (!username || !password) {
              return 'Please enter both username and password.';
            }
            if (password.length < 6) {
              return 'Password must be at least 6 characters long.';
            }
            if (!/\\d/.test(password)) {
              return 'Password must include at least 1 number.';
            }
            return null;
          }

          async function submitAuth(endpoint) {
            const username = usernameInput.value.trim();
            const password = passwordInput.value;
            const errMsg = validateClient(username, password);
            if (errMsg) {
              statusBox.textContent = errMsg;
              return;
            }

            statusBox.textContent = 'Please wait...';
            try {
              const res = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password })
              });
              const data = await res.json().catch(() => ({}));
              if (!res.ok) {
                statusBox.textContent = data.error || 'Authentication failed.';
                return;
              }
              window.location.href = '/';
            } catch (err) {
              console.error('Auth error:', err);
              statusBox.textContent = 'Network error. Please try again.';
            }
          }

          if (loginForm) {
            loginForm.addEventListener('submit', (e) => {
              e.preventDefault();
              submitAuth('/api/login');
            });
          }

          if (registerBtn) {
            registerBtn.addEventListener('click', () => {
              submitAuth('/api/register');
            });
          }
        `.replace(/<\//g, "<\\/")
      }
    })
  );
}

function renderPage(Component = TextBoxPage, title = "Nikola Tesla - Interactive Conversation") {
  const body = renderToString(React.createElement(Component));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>${GLOBAL_CSS}</style>
</head>
<body>${body}</body>
</html>`;
}

app.get("/", (req, res) => {
  res.send(renderPage(TextBoxPage, "Nikola Tesla - Interactive Conversation"));
});

app.get("/chat", (req, res) => {
  res.send(renderPage(TextBoxPage, "Nikola Tesla - Interactive Conversation"));
});

app.get("/disclaimer", (req, res) => {
  res.send(renderPage(disclaimerText, "Disclaimer - Nikola Tesla"));
});

app.get("/login", (req, res) => {
  res.send(renderPage(LoginPage, "Login - Nikola Tesla"));
});

app.get("/api/me", (req, res) => {
  res.json({ user: req.user });
});

app.post("/api/register", async (req, res) => {
  try {
    const rawUsername = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!rawUsername) {
      return res.status(400).json({ error: "Username is required." });
    }
    const pwError = validatePassword(password);
    if (pwError) {
      return res.status(400).json({ error: pwError });
    }

    const result = await enqueueWrite(() => {
      const users = loadUsersSafe();
      const exists = users.some((u) => u.username.toLowerCase() === rawUsername.toLowerCase());
      if (exists) {
        return { conflict: true };
      }
      const user = {
        id: crypto.randomUUID(),
        username: rawUsername,
        passwordHash: hashPassword(password),
        createdAt: new Date().toISOString()
      };
      users.push(user);
      saveUsers(users);
      loadUserChatSafe(user.id);
      return { user };
    });

    if (result.conflict) {
      return res.status(409).json({ error: "That username is already taken." });
    }

    setSessionCookie(res, result.user.id);
    res.status(201).json({ user: { id: result.user.id, username: result.user.username } });
  } catch (err) {
    console.error("Register error:", err);
    res.status(500).json({ error: "Could not create account." });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const rawUsername = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!rawUsername || !password) {
      return res.status(400).json({ error: "Please enter both username and password." });
    }

    const users = loadUsersSafe();
    const user = users.find((u) => u.username.toLowerCase() === rawUsername.toLowerCase());
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: "Invalid username or password." });
    }

    setSessionCookie(res, user.id);
    res.json({ user: { id: user.id, username: user.username } });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ error: "Login failed." });
  }
});

app.post("/api/logout", (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

// Guest returns in-memory session messages; logged-in user loads persisted account history.
app.get("/api/history", async (req, res) => {
  try {
    if (!req.user) {
      const guest = ensureGuestChat();
      return res.json({
        messages: guest.messages,
        rudeStrikes: guest.state?.rudeStrikes ?? 0,
        persisted: false
      });
    }

    const data = await enqueueWrite(() => loadUserChatSafe(req.user.id));
    res.json({
      messages: data.messages,
      rudeStrikes: data.state?.rudeStrikes ?? 0,
      persisted: true
    });
  } catch (err) {
    console.error("History read error:", err);
    res.status(500).json({ error: "Could not read chat history" });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { message, nodeId } = req.body ?? {};
    let userText;

    if (nodeId !== undefined) {
      if (typeof nodeId !== "string" || !NODE_ID_PATTERN.test(nodeId)) {
        return res.status(400).json({ error: "Invalid conversation choice." });
      }
      userText = nodeId;
    } else {
      userText = typeof message === "string" ? message.trim() : "";
      if (!userText) {
        return res.status(400).json({ error: "Message is required." });
      }
      if (userText.length > MAX_MESSAGE_LENGTH) {
        return res.status(400).json({ error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters).` });
      }
    }

    // Guest mode: keep in memory only (not saved beyond session).
    if (!req.user) {
      const guest = ensureGuestChat();
      const result = nodeId !== undefined
        ? respondToNode(nodeId, guest.state)
        : respond(userText, guest.state);

      if (!result || typeof result.reply !== "string") {
        return res.status(500).json({ error: "Engine returned an invalid response." });
      }

      const displayUserText = nodeId !== undefined ? (result.choiceLabel ?? nodeId) : userText;
      if (result.state !== undefined) {
        guestState = result.state;
      }
      const userEntry = { sender: "user", text: displayUserText };
      const botEntry = botEntryFrom(result);
      guestMessages.push(userEntry, botEntry);

      return res.status(201).json({
        reply: result.reply,
        nodeId: result.nodeId ?? null,
        followUps: Array.isArray(result.followUps) ? result.followUps : [],
        source: result.source ?? null,
        ended: Boolean(result.ended),
        rudeStrikes: result.state?.rudeStrikes ?? 0,
        userEntry,
        botEntry
      });
    }

    // Logged-in mode: load, update, and persist to user's account chat file.
    const payload = await enqueueWrite(() => {
      const current = loadUserChatSafe(req.user.id);
      const result = nodeId !== undefined
        ? respondToNode(nodeId, current.state)
        : respond(userText, current.state);

      if (!result || typeof result.reply !== "string") {
        return { error: "Engine returned an invalid response.", status: 500 };
      }

      const displayUserText = nodeId !== undefined ? (result.choiceLabel ?? nodeId) : userText;
      const nextState = result.state !== undefined ? result.state : current.state;
      const userEntry = { sender: "user", text: displayUserText };
      const botEntry = botEntryFrom(result);
      const nextMessages = [...current.messages, userEntry, botEntry];

      saveUserChat(req.user.id, nextState, nextMessages);

      return {
        status: 201,
        body: {
          reply: result.reply,
          nodeId: result.nodeId ?? null,
          followUps: Array.isArray(result.followUps) ? result.followUps : [],
          source: result.source ?? null,
          ended: Boolean(result.ended),
          rudeStrikes: nextState?.rudeStrikes ?? 0,
          userEntry,
          botEntry
        }
      };
    });

    if (payload.error) {
      return res.status(payload.status).json({ error: payload.error });
    }
    res.status(payload.status).json(payload.body);
  } catch (err) {
    console.error("Chat route error:", err);
    res.status(500).json({ error: "Failed to process chat message" });
  }
});

app.post("/api/new-chat", async (req, res) => {
  try {
    const start = startConversation();
    const greetingEntry = botEntryFrom(start);

    if (!req.user) {
      guestState = start.state;
      guestMessages = [greetingEntry];
      return res.status(201).json({
        greeting: start.reply,
        followUps: start.followUps ?? [],
        messages: guestMessages
      });
    }

    const messages = await enqueueWrite(() => {
      const nextMessages = [greetingEntry];
      saveUserChat(req.user.id, start.state, nextMessages);
      return nextMessages;
    });

    res.status(201).json({
      greeting: start.reply,
      followUps: start.followUps ?? [],
      messages
    });
  } catch (err) {
    console.error("New chat error:", err);
    res.status(500).json({ error: "Failed to start new conversation" });
  }
});

app.listen(PORT, () => {
  ensureStorageDirs();
  console.log(`Tesla Bot running at http://localhost:${PORT}`);
});
