
// ============================================
// SAA VOICE SYSTEM
// MAIN SERVER
// ============================================

const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

const PORT = process.env.PORT || 3000;
const CODE_LIFETIME = 10 * 60 * 1000;

// ============================================
// MIDDLEWARE
// ============================================

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ============================================
// TEMPORARY DATABASE
// ============================================

const accounts = new Map();
const codes = new Map();
const sessions = new Map();

// ============================================
// HELPERS
// ============================================

function createCode() {
    return crypto.randomInt(100000, 999999).toString();
}

function createId() {
    return crypto.randomUUID();
}

function cleanExpiredCodes() {
    const now = Date.now();

    for (const [code, data] of codes) {
        if (data.expiresAt <= now) {
            codes.delete(code);
        }
    }
}

async function robloxRequest(username) {
    const response = await fetch(
        "https://users.roblox.com/v1/usernames/users",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                usernames: [username],
                excludeBannedUsers: true
            })
        }
    );

    if (!response.ok) {
        throw new Error("Roblox API error");
    }

    const result = await response.json();

    return result.data?.[0] || null;
}

// ============================================
// STATUS
// ============================================

app.get("/api/status", (req, res) => {
    res.json({
        success: true,
        system: "SAA VOICE SYSTEM",
        status: "ONLINE",
        accounts: accounts.size,
        sessions: sessions.size
    });
});

// ============================================
// LINK ROBLOX ACCOUNT
// ============================================

app.post("/api/link", async (req, res) => {
    try {
        const username = String(req.body.username || "").trim();

        if (!username || username.length > 20) {
            return res.status(400).json({
                success: false,
                error: "اسم Roblox غير صحيح"
            });
        }

        const user = await robloxRequest(username);

        if (!user) {
            return res.status(404).json({
                success: false,
                error: "لم يتم العثور على حساب Roblox"
            });
        }

        const account = {
            userId: user.id,
            username: user.name,
            displayName: user.displayName,
            linkedAt: Date.now()
        };

        accounts.set(String(user.id), account);

        res.json({
            success: true,
            account
        });

    } catch (error) {
        console.error("LINK ERROR:", error);

        res.status(500).json({
            success: false,
            error: "تعذر ربط حساب Roblox"
        });
    }
});

// ============================================
// CREATE VOICE CODE
// ============================================

app.post("/api/create-code", (req, res) => {
    cleanExpiredCodes();

    const userId = String(req.body.userId || "");
    const account = accounts.get(userId);

    if (!account) {
        return res.status(404).json({
            success: false,
            error: "اربط حساب Roblox أولاً"
        });
    }

    // حذف الأكواد السابقة للحساب
    for (const [oldCode, data] of codes) {
        if (data.userId === userId) {
            codes.delete(oldCode);
        }
    }

    const code = createCode();
    const sessionId = createId();

    const data = {
        code,
        userId,
        username: account.username,
        sessionId,
        createdAt: Date.now(),
        expiresAt: Date.now() + CODE_LIFETIME,
        used: false
    };

    codes.set(code, data);

    sessions.set(sessionId, {
        sessionId,
        userId,
        username: account.username,
        clients: new Set(),
        createdAt: Date.now()
    });

    res.json({
        success: true,
        code,
        sessionId,
        username: account.username,
        expiresIn: CODE_LIFETIME / 1000
    });
});

// ============================================
// VERIFY CODE
// ============================================

app.post("/api/verify-code", (req, res) => {
    cleanExpiredCodes();

    const code = String(req.body.code || "").trim();
    const data = codes.get(code);

    if (!data) {
        return res.status(404).json({
            success: false,
            error: "الكود غير صحيح أو انتهت صلاحيته"
        });
    }

    if (data.used) {
        return res.status(409).json({
            success: false,
            error: "تم استخدام هذا الكود مسبقاً"
        });
    }

    data.used = true;

    res.json({
        success: true,
        sessionId: data.sessionId,
        username: data.username,
        userId: data.userId
    });
});

// ============================================
// GET SESSION
// ============================================

app.get("/api/session/:id", (req, res) => {
    const session = sessions.get(req.params.id);

    if (!session) {
        return res.status(404).json({
            success: false,
            error: "الجلسة غير موجودة"
        });
    }

    res.json({
        success: true,
        session: {
            sessionId: session.sessionId,
            username: session.username,
            connectedClients: session.clients.size
        }
    });
});

// ============================================
// WEBSOCKET CONNECTION
// ============================================

server.on("upgrade", (request, socket, head) => {
    const url = new URL(
        request.url,
        `http://${request.headers.host}`
    );

    if (url.pathname !== "/voice") {
        socket.destroy();
        return;
    }

    const sessionId = url.searchParams.get("sessionId");
    const session = sessions.get(sessionId);

    if (!session) {
        socket.destroy();
        return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
        ws.sessionId = sessionId;
        wss.emit("connection", ws, request);
    });
});

// ============================================
// VOICE SIGNALING
// ============================================

wss.on("connection", (ws) => {
    const session = sessions.get(ws.sessionId);

    if (!session) {
        ws.close();
        return;
    }

    if (session.clients.size >= 2) {
        ws.close(1008, "Session full");
        return;
    }

    session.clients.add(ws);

    ws.send(JSON.stringify({
        type: "connected",
        sessionId: session.sessionId,
        username: session.username
    }));

    // إشعار الطرف الآخر
    for (const client of session.clients) {
        if (client !== ws && client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({
                type: "peer-joined"
            }));
        }
    }

    ws.on("message", (rawMessage) => {
        try {
            const message = JSON.parse(rawMessage.toString());

            const allowedTypes = [
                "offer",
                "answer",
                "ice-candidate",
                "hangup"
            ];

            if (!allowedTypes.includes(message.type)) {
                return;
            }

            for (const client of session.clients) {
                if (
                    client !== ws &&
                    client.readyState === WebSocket.OPEN
                ) {
                    client.send(JSON.stringify(message));
                }
            }

        } catch (error) {
            console.error("WEBSOCKET MESSAGE ERROR:", error);
        }
    });

    ws.on("close", () => {
        session.clients.delete(ws);

        for (const client of session.clients) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(JSON.stringify({
                    type: "peer-left"
                }));
            }
        }
    });

    ws.on("error", (error) => {
        console.error("WEBSOCKET ERROR:", error);
    });
});

// ============================================
// CLEANUP
// ============================================

setInterval(() => {
    cleanExpiredCodes();

    for (const [sessionId, session] of sessions) {
        if (
            session.clients.size === 0 &&
            Date.now() - session.createdAt > CODE_LIFETIME
        ) {
            sessions.delete(sessionId);
        }
    }
}, 60 * 1000);

// ============================================
// START SERVER
// ============================================

server.listen(PORT, () => {
    console.log("================================");
    console.log("SAA VOICE SYSTEM ONLINE");
    console.log(`PORT: ${PORT}`);
    console.log(`URL: http://localhost:${PORT}`);
    console.log("WEBSOCKET: READY");
    console.log("================================");
});
