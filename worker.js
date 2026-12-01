/**
 * Cloudflare Worker Proxy & Quản lý Mã khóa cho ứng dụng Gia Sư AI Toán Phổ Thông
 * Tác giả: Nguyễn Anh Tuấn – THPT Trần Văn Dư
 */

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            ...CORS_HEADERS,
        },
    });
}

function generateAccessCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const randomBytes = new Uint8Array(8);
    crypto.getRandomValues(randomBytes);
    const part = (offset) =>
        Array.from({ length: 4 }, (_, i) => chars[randomBytes[offset + i] % chars.length]).join("");
    return `TVD-${part(0)}-${part(4)}`;
}

function timingSafeEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
        return false;
    }
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
}

function formatQuota(record) {
    return {
        name: record.name,
        used: record.used || 0,
        max: record.unlimited ? "unlimited" : record.max,
        unlimited: Boolean(record.unlimited),
        deviceId: record.deviceId || null,
        expiresAt: record.expiresAt,
        active: record.active !== false,
    };
}

function getRemainingTtlSeconds(record) {
    if (!record?.expiresAt) return undefined;
    const expMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expMs)) return undefined;
    const diffSec = Math.floor((expMs - Date.now()) / 1000);
    return diffSec > 60 ? diffSec : undefined;
}

async function saveKeyRecord(kv, accessKey, record) {
    const ttl = getRemainingTtlSeconds(record);
    if (ttl) {
        await kv.put(`key:${accessKey}`, JSON.stringify(record), { expirationTtl: ttl });
    } else {
        await kv.put(`key:${accessKey}`, JSON.stringify(record));
    }
}

async function loadAndValidateKey(kv, accessKey, deviceId, { bindDevice = true } = {}) {
    if (!accessKey) {
        return { ok: false, status: 401, error: "Thiếu mã khóa truy cập." };
    }

    const rawRecord = await kv.get(`key:${accessKey}`);
    if (!rawRecord) {
        return { ok: false, status: 403, error: "Mã khóa không tồn tại hoặc nhập chưa đúng." };
    }

    let record;
    try {
        record = JSON.parse(rawRecord);
    } catch {
        return { ok: false, status: 500, error: "Dữ liệu mã khóa trong KV bị lỗi định dạng." };
    }

    if (record.active === false) {
        return { ok: false, status: 403, error: "Mã khóa này đã bị giáo viên khóa." };
    }
    if (record.expiresAt && Date.now() > Date.parse(record.expiresAt)) {
        return { ok: false, status: 403, error: "Mã khóa đã hết thời hạn sử dụng." };
    }
    if (!record.unlimited && typeof record.max === "number" && (record.used || 0) >= record.max) {
        return { ok: false, status: 403, error: `Mã khóa đã dùng hết ${record.max} lượt cho phép.` };
    }

    let mutated = false;
    if (deviceId) {
        if (!record.deviceId) {
            if (bindDevice) {
                record.deviceId = deviceId;
                record.boundAt = new Date().toISOString();
                mutated = true;
            }
        } else if (record.deviceId !== deviceId) {
            return {
                ok: false,
                status: 403,
                error: "Mã khóa này đã được kích hoạt cố định trên một thiết bị khác.",
            };
        }
    }

    if (mutated) {
        await saveKeyRecord(kv, accessKey, record);
    }

    return { ok: true, record };
}

export default {
    async fetch(request, env) {
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        // Endpoint kiểm tra kết nối Worker
        if (request.method === "GET") {
            const hasApiKey = Boolean((env.GEMINI_API_KEY || "").trim());
            const hasKV = Boolean(env.KEYS_KV);
            const hasAdmin = Boolean((env.ADMIN_SECRET || "").trim());
            return new Response(
                `Cloudflare Worker đang hoạt động bình thường (Gemini API: ${
                    hasApiKey ? "OK" : "Thiếu GEMINI_API_KEY"
                }, KV: ${hasKV ? "OK" : "Chưa gắn KEYS_KV"}, Admin: ${
                    hasAdmin ? "OK" : "Thiếu ADMIN_SECRET"
                }).`,
                {
                    status: 200,
                    headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS_HEADERS },
                }
            );
        }

        if (request.method !== "POST") {
            return jsonResponse({ ok: false, error: "Phương thức không được hỗ trợ." }, 405);
        }

        let body;
        try {
            body = await request.json();
        } catch {
            return jsonResponse({ ok: false, error: "Dữ liệu gửi lên không phải JSON hợp lệ." }, 400);
        }

        if (!body || typeof body !== "object" || Array.isArray(body)) {
            return jsonResponse({ ok: false, error: "Dữ liệu gửi lên không hợp lệ." }, 400);
        }

        const adminSecretEnv = String(env.ADMIN_SECRET || "").trim();
        const geminiApiKey = String(env.GEMINI_API_KEY || "").trim();

        // =====================================================================
        // LUỒNG 1: CẤP MÃ KHÓA MỚI (action === "issue_key")
        // =====================================================================
        if (body.action === "issue_key") {
            if (!adminSecretEnv) {
                return jsonResponse(
                    { ok: false, error: "Chưa cấu hình biến môi trường ADMIN_SECRET trên Worker." },
                    500
                );
            }
            if (!env.KEYS_KV) {
                return jsonResponse(
                    { ok: false, error: "Chưa gắn KV Namespace tên KEYS_KV cho Worker." },
                    500
                );
            }
            const providedSecret = String(body.adminSecret || "").trim();
            if (!providedSecret || !timingSafeEqual(providedSecret, adminSecretEnv)) {
                return jsonResponse({ ok: false, error: "Sai mã quản trị (ADMIN_SECRET)." }, 401);
            }

            const name = String(body.name || "Học sinh").trim().slice(0, 80) || "Học sinh";
            const unlimited = Boolean(body.unlimited);
            const maxNum = Number(body.max);
            const max = unlimited
                ? null
                : Number.isFinite(maxNum) && maxNum > 0
                  ? Math.min(1000000, Math.floor(maxNum))
                  : 100;
            const daysNum = Number(body.days);
            const days =
                Number.isFinite(daysNum) && daysNum > 0
                    ? Math.min(3650, Math.max(1, Math.floor(daysNum)))
                    : 365;

            const now = Date.now();
            const expiresAt = new Date(now + days * 24 * 60 * 60 * 1000).toISOString();

            let code = generateAccessCode();
            let exists = await env.KEYS_KV.get(`key:${code}`);
            let retries = 0;
            while (exists && retries < 5) {
                code = generateAccessCode();
                exists = await env.KEYS_KV.get(`key:${code}`);
                retries++;
            }

            const record = {
                code,
                name,
                max,
                unlimited,
                used: 0,
                active: true,
                deviceId: null,
                createdAt: new Date(now).toISOString(),
                expiresAt,
            };

            await saveKeyRecord(env.KEYS_KV, code, record);
            return jsonResponse({
                ok: true,
                code,
                record,
                quota: formatQuota(record),
            });
        }

        // =====================================================================
        // LUỒNG 1B: KIỂM TRA / KÍCH HOẠT MÃ KHÓA (action === "verify_key")
        // =====================================================================
        if (body.action === "verify_key") {
            const accessKey = String(body.accessKey || "").trim().toUpperCase();
            const deviceId = String(body.deviceId || "").trim();

            if (!accessKey) {
                return jsonResponse({ ok: false, error: "Thiếu mã khóa truy cập." }, 400);
            }
            if (!env.KEYS_KV) {
                return jsonResponse(
                    { ok: false, error: "Chưa gắn KV Namespace tên KEYS_KV cho Worker." },
                    500
                );
            }

            const check = await loadAndValidateKey(env.KEYS_KV, accessKey, deviceId, {
                bindDevice: true,
            });
            if (!check.ok) {
                return jsonResponse({ ok: false, error: check.error }, check.status);
            }

            return jsonResponse({
                ok: true,
                code: accessKey,
                quota: formatQuota(check.record),
            });
        }

        // =====================================================================
        // LUỒNG 2: XÁC THỰC MÃ KHÓA & GỌI GEMINI API
        // =====================================================================
        const accessKey = String(body.accessKey || "").trim().toUpperCase();
        const deviceId = String(body.deviceId || "").trim();
        const prompt = String(body.prompt || "").trim();
        const systemPrompt = String(body.systemPrompt || "").trim();
        const requestedModel = String(body.model || env.GEMINI_MODEL || "gemini-2.5-flash").trim();

        if (!accessKey) {
            return jsonResponse({ ok: false, error: "Thiếu mã khóa truy cập." }, 401);
        }
        if (!prompt) {
            return jsonResponse({ ok: false, error: "Thiếu nội dung câu hỏi gửi tới AI." }, 400);
        }
        if (!geminiApiKey) {
            return jsonResponse({ ok: false, error: "Máy chủ chưa cấu hình GEMINI_API_KEY." }, 500);
        }
        if (!env.KEYS_KV) {
            return jsonResponse(
                { ok: false, error: "Chưa gắn KV Namespace tên KEYS_KV cho Worker." },
                500
            );
        }

        const check = await loadAndValidateKey(env.KEYS_KV, accessKey, deviceId, {
            bindDevice: true,
        });
        if (!check.ok) {
            return jsonResponse({ ok: false, error: check.error }, check.status);
        }

        const record = check.record;

        const modelMap = {
            "gemini-2.5-flash": "gemini-2.5-flash",
            "gemini-2.5-flash-lite": "gemini-2.5-flash-lite",
            "gemini-2.5-pro": "gemini-2.5-pro",
        };
        const targetGeminiModel = modelMap[requestedModel] || requestedModel;

        const geminiPayload = {
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
                temperature: 0.35,
                maxOutputTokens: 8192,
            },
        };

        if (systemPrompt) {
            geminiPayload.systemInstruction = {
                parts: [{ text: systemPrompt }],
            };
        }

        try {
            const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
                targetGeminiModel
            )}:generateContent?key=${encodeURIComponent(geminiApiKey)}`;

            const geminiRes = await fetch(apiUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(geminiPayload),
            });

            const rawText = await geminiRes.text();
            let geminiData;
            try {
                geminiData = JSON.parse(rawText);
            } catch {
                geminiData = {};
            }

            if (!geminiRes.ok) {
                const errMsg =
                    geminiData?.error?.message || `Lỗi từ Gemini API (HTTP ${geminiRes.status})`;
                return jsonResponse({ ok: false, error: errMsg }, geminiRes.status);
            }

            record.used = (record.used || 0) + 1;
            record.lastUsedAt = new Date().toISOString();
            await saveKeyRecord(env.KEYS_KV, accessKey, record);

            return jsonResponse({
                ok: true,
                candidates: geminiData.candidates || [],
                quota: formatQuota(record),
            });
        } catch (err) {
            return jsonResponse(
                { ok: false, error: `Lỗi kết nối tới Gemini API: ${err.message}` },
                502
            );
        }
    },
};
