const workerEndpoint = String(window.APP_CONFIG?.WORKER_URL || "").trim().replace(/\/+$/, "");

async function callWorker(payload) {
    const res = await fetch(workerEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || data.ok === false || data.success === false) {
        throw new Error(data.error || `Lỗi kết nối Worker (HTTP ${res.status})`);
    }
    return data;
}
