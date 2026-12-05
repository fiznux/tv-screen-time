import Redis from 'ioredis';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const CHANNEL = 'tv_screentime:events';

function createClient(name) {
  const client = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false
  });
  client.on('error', (err) => {
    if (process.env.NODE_ENV !== 'test') {
      console.error(`[redis:${name}]`, err?.message || err);
    }
  });
  return client;
}

export const redis = createClient('main');
export const redisPub = createClient('pub');
export const redisSub = createClient('sub');

let subscribed = false;
const handlers = new Set();

export async function initRedis() {
  if (!subscribed) {
    await redisSub.subscribe(CHANNEL);
    redisSub.on('message', (chan, raw) => {
      if (chan !== CHANNEL) return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      for (const fn of handlers) {
        try {
          fn(msg);
        } catch {}
      }
    });
    subscribed = true;
  }
}

export function onRedisEvent(fn) {
  handlers.add(fn);
  return () => handlers.delete(fn);
}

export async function publishEvent(payload) {
  try {
    await redisPub.publish(CHANNEL, JSON.stringify(payload));
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') {
      console.error('[redis:publish]', err?.message || err);
    }
  }
}

const RATE_LIMIT_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return current
`;

export async function checkRateLimit(key, maxHits, windowMs) {
  const count = await redis.eval(RATE_LIMIT_LUA, 1, `rl:${key}`, String(windowMs));
  return Number(count) <= maxHits;
}

export async function createWsTicket(uid, ttlSeconds = 30) {
  const ticket = cryptoRandomHex(16);
  await redis.set(`wsticket:${ticket}`, uid, 'EX', ttlSeconds);
  return ticket;
}

export async function consumeWsTicket(ticket) {
  if (!ticket) return null;
  const uid = await redis.getdel(`wsticket:${ticket}`);
  return uid || null;
}

export async function setPendingScreenshot(tvId, data, ttlSeconds = 30) {
  await redis.set(`pshot:${tvId}`, JSON.stringify(data), 'EX', ttlSeconds);
}

export async function getPendingScreenshot(tvId) {
  const raw = await redis.get(`pshot:${tvId}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function deletePendingScreenshot(tvId) {
  await redis.del(`pshot:${tvId}`);
}

export async function setEphemeralScreenshot(tvId, data, ttlSeconds = 30) {
  await redis.set(`eshot:${tvId}`, JSON.stringify(data), 'EX', ttlSeconds);
}

export async function consumeEphemeralScreenshot(tvId) {
  const raw = await redis.getdel(`eshot:${tvId}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function setPendingTimeRequest(tvId, data, ttlSeconds = 600) {
  await redis.set(`treq:${tvId}`, JSON.stringify(data), 'EX', ttlSeconds);
  if (data?.approveToken) {
    await redis.set(`treq_tok:${data.approveToken}`, tvId, 'EX', ttlSeconds);
  }
}

export async function getPendingTimeRequest(tvId) {
  const raw = await redis.get(`treq:${tvId}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function getPendingTimeRequestByToken(approveToken) {
  if (!approveToken) return null;
  const tvId = await redis.get(`treq_tok:${approveToken}`);
  if (!tvId) return null;
  const reqInfo = await getPendingTimeRequest(tvId);
  return reqInfo ? { tvId, reqInfo } : null;
}

export async function deletePendingTimeRequest(tvId) {
  const existing = await getPendingTimeRequest(tvId);
  await redis.del(`treq:${tvId}`);
  if (existing?.approveToken) {
    await redis.del(`treq_tok:${existing.approveToken}`);
  }
}

export async function closeRedis() {
  await Promise.allSettled([redis.quit(), redisPub.quit(), redisSub.quit()]);
}

import crypto from 'node:crypto';
function cryptoRandomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}
