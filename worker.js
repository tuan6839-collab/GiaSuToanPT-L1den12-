/**
 * Cloudflare Worker Proxy & Quản lý Mã khóa cho ứng dụng Gia Sư AI Toán Phổ Thông
 * Tác giả: Nguyễn Anh Tuấn – THPT Trần Văn Dư
 *
 * Biến môi trường & KV cần cấu hình trên Cloudflare Dashboard:
 * - Secret: GEMINI_API_KEY (API Key từ Google AI Studio)
 * - Secret: ADMIN_SECRET (Mật khẩu quản trị để tạo / quản lý mã khóa)
 * - KV Namespace Binding: KEYS_KV (Lưu trữ thông tin mã khóa, lượt dùng, thiết bị kích hoạt)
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

export default {
    async fetch(request, env) {
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        // Endpoint kiểm tra kết nối Worker (nút "Kiểm tra kết nối Worker" trong HTML)
        if (request.method === "GET") {
            const hasApiKey = Boolean((env.GEMINI_API_KEY || "").trim());
            const hasKV = Boolean(env.KEYS_KV);
            return new Response(
                `Cloudflare Worker đang hoạt động bình thường (Gemini API: ${hasApiKey ? "OK" : "Thiếu GEMINI_API_KEY"}, KV: ${hasKV ? "OK" : "Chưa gắn KEYS_KV"}).`,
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
            const ttlSeconds = Math.max(60, Math.ceil((days * 24 * 60 * 60 * 1000) / 1000));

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

            await env.KEYS_KV.put(`key:${code}`, JSON.stringify(record), { expirationTtl: ttlSeconds });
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

            const rawRecord = await env.KEYS_KV.get(`key:${accessKey}`);
            if (!rawRecord) {
                return jsonResponse(
                    { ok: false, error: "Mã khóa không tồn tại hoặc nhập chưa đúng." },
                    403
                );
            }

            const record = JSON.parse(rawRecord);
            if (record.active === false) {
                return jsonResponse({ ok: false, error: "Mã khóa này đã bị giáo viên khóa." }, 403);
            }
            if (record.expiresAt && Date.now() > Date.parse(record.expiresAt)) {
                return jsonResponse({ ok: false, error: "Mã khóa đã hết thời hạn sử dụng." }, 403);
            }
            if (!record.unlimited && typeof record.max === "number" && record.used >= record.max) {
                return jsonResponse(
                    { ok: false, error: `Mã khóa đã dùng hết ${record.max} lượt cho phép.` },
                    403
                );
            }
            if (deviceId) {
                if (!record.deviceId) {
                    record.deviceId = deviceId;
                    record.boundAt = new Date().toISOString();
                    await env.KEYS_KV.put(`key:${accessKey}`, JSON.stringify(record));
                } else if (record.deviceId !== deviceId) {
                    return jsonResponse(
                        {
                            ok: false,
                            error: "Mã khóa này đã được kích hoạt cố định trên một thiết bị khác.",
                        },
                        403
                    );
                }
            }

            return jsonResponse({
                ok: true,
                code: accessKey,
                quota: formatQuota(record),
            });
        }

        // =====================================================================
        // LUỒNG 2: XÁC THỰC MÃ KHÓA & GỌI GEMINI API
        // =====================================================================
        const accessKey = String(body.accessKey || "").trim().toUpperCase();
        const deviceId = String(body.deviceId || "").trim();
        const prompt = String(body.prompt || "").trim();
        const systemPrompt = String(body.systemPrompt || "").trim();
        const requestedModel = String(body.model || "gemini-3.6-flash").trim();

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

        const rawRecord = await env.KEYS_KV.get(`key:${accessKey}`);
        if (!rawRecord) {
            return jsonResponse(
                { ok: false, error: "Mã khóa không tồn tại hoặc nhập chưa đúng." },
                403
            );
        }

        const record = JSON.parse(rawRecord);

        if (record.active === false) {
            return jsonResponse({ ok: false, error: "Mã khóa này đã bị giáo viên khóa." }, 403);
        }
        if (record.expiresAt && Date.now() > Date.parse(record.expiresAt)) {
            return jsonResponse({ ok: false, error: "Mã khóa đã hết thời hạn sử dụng." }, 403);
        }
        if (!record.unlimited && typeof record.max === "number" && record.used >= record.max) {
            return jsonResponse(
                { ok: false, error: `Mã khóa đã dùng hết ${record.max} lượt cho phép.` },
                403
            );
        }
        if (deviceId) {
            if (!record.deviceId) {
                record.deviceId = deviceId;
                record.boundAt = new Date().toISOString();
                await env.KEYS_KV.put(`key:${accessKey}`, JSON.stringify(record));
            } else if (record.deviceId !== deviceId) {
                return jsonResponse(
                    {
                        ok: false,
                        error: "Mã khóa này đã được kích hoạt cố định trên một thiết bị khác.",
                    },
                    403
                );
            }
        }

        const modelMap = {
            "gemini-3.6-flash": "gemini-3.6-flash",
            "gemini-3.6-flash-lite": "gemini-3.6-flash-lite",
            "gemini-3.8-flash": "gemini-3.8-pro",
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
            await env.KEYS_KV.put(`key:${accessKey}`, JSON.stringify(record));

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
