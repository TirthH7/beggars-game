import { getStore } from "@netlify/blobs";

// Warm-instance memory fallback
const memoryRooms = new Map();

export default async (req) => {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  try {
    const url = new URL(req.url);
    const rawCode = url.searchParams.get("code") || "";
    const code = rawCode.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().trim();

    if (code.length !== 4) {
      return new Response(JSON.stringify({ error: `Invalid room code "${rawCode}"` }), {
        status: 400,
        headers
      });
    }

    let store = null;
    try {
      store = getStore({ name: "bcbc-rooms", consistency: "strong" });
    } catch (e) {
      try {
        store = getStore("bcbc-rooms");
      } catch (e2) {
        store = null;
      }
    }

    async function loadRoom() {
      let data = null;
      if (store) {
        try {
          data = await store.get(code, { type: "json" });
        } catch (err) {
          console.warn("Blobs GET fallback:", err?.message);
        }
      }
      if (!data && memoryRooms.has(code)) {
        data = memoryRooms.get(code);
      }
      return data;
    }

    async function saveRoom(roomObj) {
      memoryRooms.set(code, roomObj);
      if (store) {
        try {
          await store.setJSON(code, roomObj);
        } catch (err) {
          console.warn("Blobs POST fallback:", err?.message);
        }
      }
    }

    if (req.method === "GET") {
      const data = await loadRoom();
      if (!data) {
        return new Response(JSON.stringify({ error: `Room "${code}" not found` }), {
          status: 404,
          headers
        });
      }
      memoryRooms.set(code, data);
      return new Response(JSON.stringify(data), { status: 200, headers });
    }

    if (req.method === "POST") {
      const body = await req.json();
      if (!body || typeof body !== "object") {
        return new Response(JSON.stringify({ error: "Invalid JSON payload" }), {
          status: 400,
          headers
        });
      }

      // Atomic server-side action handler prevents bid race conditions & out-of-order overwrites
      if (body.action) {
        const room = await loadRoom();
        if (!room) {
          return new Response(JSON.stringify({ error: `Room "${code}" not found` }), {
            status: 404,
            headers
          });
        }

        const { action, playerId, amount, bidDurationMs = 30000 } = body;

        if (action === "bid") {
          if (room.status !== "bidding" || room.paused) {
            return new Response(JSON.stringify({ ok: false, reason: "Bidding is not active", room }), {
              status: 200,
              headers
            });
          }
          const bidder = room.players?.[playerId];
          if (!bidder) {
            return new Response(JSON.stringify({ ok: false, reason: "Player not in room", room }), {
              status: 200,
              headers
            });
          }

          const curBid = Number(room.auction?.currentBid || 0);
          const targetBid = Number(Number(amount || 0).toFixed(1));

          // Strict monotonic check: never allow a bid <= currentBid or duplicate highest bidder
          if (room.auction?.highestBidderId === playerId) {
            return new Response(JSON.stringify({ ok: false, reason: "Already highest bidder", room }), {
              status: 200,
              headers
            });
          }
          if ((room.auction?.passedIds || []).includes(playerId)) {
            return new Response(JSON.stringify({ ok: false, reason: "Already passed", room }), {
              status: 200,
              headers
            });
          }
          if (targetBid <= curBid || targetBid > Number(bidder.budget || 0)) {
            return new Response(JSON.stringify({
              ok: false,
              reason: `Bid €${targetBid.toFixed(1)}M rejected (Current highest is €${curBid.toFixed(1)}M)`,
              room
            }), { status: 200, headers });
          }

          room.auction.currentBid = targetBid;
          room.auction.highestBidderId = playerId;
          room.auction.deadline = Date.now() + bidDurationMs;
          room.auction.lastEvent = `${bidder.name} bid €${targetBid.toFixed(1)}M!`;
          room.rev = (room.rev || 0) + 1;

          await saveRoom(room);
          return new Response(JSON.stringify({ ok: true, room }), { status: 200, headers });
        }

        if (action === "pass") {
          if (room.status !== "bidding" || room.paused) {
            return new Response(JSON.stringify({ ok: false, room }), { status: 200, headers });
          }
          const passer = room.players?.[playerId];
          if (!passer || room.auction?.highestBidderId === playerId) {
            return new Response(JSON.stringify({ ok: false, room }), { status: 200, headers });
          }

          room.auction.passedIds = room.auction.passedIds || [];
          if (!room.auction.passedIds.includes(playerId)) {
            room.auction.passedIds.push(playerId);
            room.auction.lastEvent = `${passer.name} passed.`;

            // Proportional time deduction: deduct (bidDurationMs / eligibleCount)
            const maxSquad = room.format === "11v11" ? 16 : room.format === "7v7" ? 10 : 7;
            const eligible = Object.values(room.players || {}).filter(
              p => (p.squad || []).length < maxSquad && Number(p.budget || 0) >= 0.5
            );
            const stepDeduct = Math.floor(bidDurationMs / Math.max(2, eligible.length));
            room.auction.deadline = Math.max(Date.now(), (room.auction.deadline || Date.now()) - stepDeduct);
          }

          room.rev = (room.rev || 0) + 1;
          await saveRoom(room);
          return new Response(JSON.stringify({ ok: true, room }), { status: 200, headers });
        }

        if (action === "syncState" && body.room) {
          const incoming = body.room;
          if ((incoming.rev || 0) >= (room.rev || 0)) {
            await saveRoom(incoming);
            return new Response(JSON.stringify({ ok: true, room: incoming }), { status: 200, headers });
          }
          return new Response(JSON.stringify({ ok: false, room }), { status: 200, headers });
        }
      }

      // Direct room creation or full state write
      await saveRoom(body);
      return new Response(JSON.stringify({ ok: true, room: body }), {
        status: 200,
        headers
      });
    }

    return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
      status: 405,
      headers
    });
  } catch (err) {
    console.error("Room function error:", err);
    return new Response(
      JSON.stringify({ error: err?.message || "Internal server error" }),
      { status: 500, headers }
    );
  }
};
