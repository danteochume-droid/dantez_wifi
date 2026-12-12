require("dotenv").config();
const http = require("http");
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2");


const db = mysql.createPool({
  host: process.env.DB_HOST || "127.0.0.1",
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "dantez_wifi",
  ssl: process.env.DB_HOST ? { rejectUnauthorized: false } : undefined
});
db.getConnection((err, conn) => {
    if (err) {
        console.error("Database connection failed:", err.message);
    } else {
        console.log("Connected to dantez_wifi database!");
        conn.release();
    }
});


const DARAJA_BASE = "https://" + "sandbox."+"safaricom.co.ke";

const PRICES = {
  "1 Hour Quick": 10,
  "3 Hours Sprint": 20,
  "6 Hours Stream": 30,
  "24 Hours Full Day": 50,
  "3 Days Weekend": 120,
  "7 Days Weekly": 250,
  "30 Days Monthly": 850,
};

const pending = new Map();

function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("0")) return "254" + digits.slice(1);
  if (digits.startsWith("254")) return digits;
  return digits;
}

function darajaTimestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return (
    d.getFullYear() +
    p(d.getMonth() + 1) +
    p(d.getDate()) +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds())
  );
}

async function getToken() {
  const key = String(process.env.DARAJA_KEY || "").trim();
  const secret = String(process.env.DARAJA_SECRET || "").trim();
  if (!key || !secret) throw new Error("Missing DARAJA_KEY or DARAJA_SECRET");

  const auth = Buffer.from(`${key}:${secret}`).toString("base64");
  const url = `${DARAJA_BASE}/oauth/v1/generate?grant_type=client_credentials`;
  const res = await fetch(url, {

    headers: {
      Authorization: `Basic ${auth}`,
      Accept: "application/json",
      "User-Agent": "DantezWifi/1.0",
    },
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`OAuth ${res.status}: ${text || "empty response (re-copy key/secret)"}`);
  }
  const data = JSON.parse(text);
  if (!data.access_token) throw new Error(text);
  return data.access_token;
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") {
    const html = fs.readFileSync(path.join(__dirname, "index.html"));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(html);
  }

  if (req.method === "POST" && req.url === "/api/stkpush") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const data = JSON.parse(body || "{}");
        if (data.method === "kcb") {
          throw new Error("KCB verification is not wired yet. Use M-Pesa.");
        }

        const amount = PRICES[data.packageName];
        const phone = normalizePhone(data.phone);
        if (!amount) throw new Error("Unknown package");
        if (!/^254[17]\d{8}$/.test(phone)) throw new Error("Use 07... or 01...");

        const publicUrl = String(process.env.PUBLIC_URL || "").replace(/\/+$/, "");
        if (!publicUrl.startsWith("https://")) {
          throw new Error("Set PUBLIC_URL to your https:// tunnel link");
        }

        const shortcode = process.env.DARAJA_SHORTCODE;
        const timestamp = darajaTimestamp();
        const password = Buffer.from(
          `${shortcode}${process.env.DARAJA_PASSKEY}${timestamp}`
        ).toString("base64");

        const token = await getToken();
        const stkUrl = `${DARAJA_BASE}/mpesa/stkpush/v1/processrequest`;
        const stkRes = await fetch(stkUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            BusinessShortCode: shortcode,
            Password: password,
            Timestamp: timestamp,
            TransactionType: "CustomerPayBillOnline",
            Amount: amount,
            PartyA: phone,
            PartyB: shortcode,
            PhoneNumber: phone,
            CallBackURL: `${publicUrl}/api/callback`,
            AccountReference: "DantezWiFi",
            TransactionDesc: data.packageName,
          }),
        });

        const stk = await stkRes.json();
        if (stk.CheckoutRequestID) {
          pending.set(stk.CheckoutRequestID, { phone, amount });
          await db.promise().query(
        "INSERT INTO transactions (phone_number, amount, checkout_request_id, status) VALUES (?, ?, ?, 'PENDING')",
        [phone, amount, stk.CheckoutRequestID]
      );
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: stk.ResponseCode === "0",
            message: stk.CustomerMessage || stk.errorMessage || "Check terminal",
          })
        );
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, message: err.message }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/callback") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async() => {
      const payload = JSON.parse(body || "{}");
      const cb = payload?.Body?.stkCallback;
      if (cb?.ResultCode === 0) {
        const voucher = "DNTZ-" + Math.floor(1000 + Math.random() * 9000);
        const items = cb?.CallbackMetadata?.Item || [];
        const receipt = items.find((i) => i.Name === "MpesaReceiptNumber")?.Value || "";
        await db.promise().query(
          "UPDATE transactions SET status = 'PAID', mpesa_receipt = ?, voucher_code = ? WHERE checkout_request_id = ?",
          [receipt, voucher, cb.CheckoutRequestID]
        );
        console.log("PAID:", cb.CheckoutRequestID, "VOUCHER:", voucher);
        pending.delete(cb.CheckoutRequestID);
      } else {
        console.log("NOT PAID:", cb?.ResultCode, cb?.ResultDesc);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ResultCode: 0, ResultDesc: "Accepted" }));
    });
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});