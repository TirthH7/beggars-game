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
      // Server-side auto-advance failsafe if lock-in deadline elapsed
      if (data.status === "lockin" && data.lockinDeadline && Date.now() >= data.lockinDeadline) {
        Object.values(data.players || {}).forEach(pl => { pl.lockedIn = true; });
        data.status = "judging";
        data.rev = (data.rev || 0) + 1;
        await saveRoom(data);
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

      if (body.action) {
        const room = await loadRoom();
        if (!room) {
          return new Response(JSON.stringify({ error: `Room "${code}" not found` }), {
            status: 404,
            headers
          });
        }

        const { action, playerId, amount, bidDurationMs = 30000 } = body;

        // Atomic transition to Lock-In so all clients switch together immediately
        if (action === "startLockIn") {
          if (room.status !== "judging") {
            room.status = "lockin";
            if (!room.lockinDeadline) {
              room.lockinDeadline = Date.now() + 45000;
            }
            room.paused = false;
            room.reveal = null;
            Object.values(room.players || {}).forEach(pl => {
              if (pl.isBot) pl.lockedIn = true;
            });
            room.rev = (room.rev || 0) + 1;
            await saveRoom(room);
          }
          return new Response(JSON.stringify({ ok: true, room }), { status: 200, headers });
        }

        // Atomic per-player Lock-In so simultaneous lock-ins never overwrite each other
        if (action === "lockIn") {
          const p = room.players?.[playerId];
          if (!p) {
            return new Response(JSON.stringify({ ok: false, room }), { status: 200, headers });
          }
          if (body.formation) p.formation = body.formation;
          if (body.lineup) p.lineup = body.lineup;
          p.lockedIn = typeof body.lockedIn === "boolean" ? body.lockedIn : !p.lockedIn;

          const allPlayers = Object.values(room.players || {});
          const allLocked = allPlayers.length > 0 && allPlayers.every(pl => pl.lockedIn || pl.isBot);
          if (allLocked) {
            allPlayers.forEach(pl => { pl.lockedIn = true; });
            room.status = "judging";
          }
          room.rev = (room.rev || 0) + 1;
          await saveRoom(room);
          return new Response(JSON.stringify({ ok: true, room }), { status: 200, headers });
        }

        // Atomic transition to Final Results
        if (action === "forceJudging") {
          const allPlayers = Object.values(room.players || {});
          allPlayers.forEach(pl => { pl.lockedIn = true; });
          room.status = "judging";
          room.rev = (room.rev || 0) + 1;
          await saveRoom(room);
          return new Response(JSON.stringify({ ok: true, room }), { status: 200, headers });
        }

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
          // Never allow stale bidding/revealing payload to regress a room already in lockin/judging
          const phaseOrder = { lobby: 0, bidding: 1, revealing: 1, lockin: 2, judging: 3 };
          const curRank = phaseOrder[room.status] || 0;
          const incRank = phaseOrder[incoming.status] || 0;
          if (incRank < curRank) {
            return new Response(JSON.stringify({ ok: false, room }), { status: 200, headers });
          }
          if ((incoming.rev || 0) >= (room.rev || 0) || incRank > curRank) {
            await saveRoom(incoming);
            return new Response(JSON.stringify({ ok: true, room: incoming }), { status: 200, headers });
          }
          return new Response(JSON.stringify({ ok: false, room }), { status: 200, headers });
        }
      }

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
