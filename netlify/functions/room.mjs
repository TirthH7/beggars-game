import { getStore } from "@netlify/blobs";

export default async (req) => {
  const url = new URL(req.url);
  const code = (url.searchParams.get("code") || "").toUpperCase().trim();

  if (!code || code.length !== 4) {
    return new Response(JSON.stringify({ error: "Invalid 4-letter room code" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  const store = getStore("bcbc-rooms");

  // GET: Fetch latest room state (bids, 15s timer, squads)
  if (req.method === "GET") {
    const data = await store.get(code, { type: "json" });
    if (!data) {
      return new Response(JSON.stringify({ error: "Room not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  // POST: Create or update room state
  if (req.method === "POST") {
    const body = await req.json();
    await store.setJSON(code, body);
    return new Response(JSON.stringify({ ok: true, room: body }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  return new Response("Method Not Allowed", { status: 405 });
};
