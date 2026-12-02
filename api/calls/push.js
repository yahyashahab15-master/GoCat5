const webpush = require("web-push");

const SUPABASE_URL = "https://rfwgvsijxweyzwvuqslt.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_LWIaOaxbzp19lV765vbbQg_kF5apL0O";

function reply(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function isValidUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { error: "Method not allowed." });
  }

  const authorization = String(req.headers.authorization || "");
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return reply(res, 401, { error: "Sign in to send a call alert." });

  const vapidPublic = process.env.GOCAT_VAPID_PUBLIC_KEY;
  const vapidPrivate = process.env.GOCAT_VAPID_PRIVATE_KEY;
  if (!vapidPublic || !vapidPrivate) {
    return reply(res, 503, { error: "Background call alerts are not configured yet." });
  }

  const callId = req.body && req.body.callId;
  if (!isValidUuid(callId)) return reply(res, 400, { error: "Invalid call invitation." });

  try {
    const userResponse = await fetch(SUPABASE_URL + "/auth/v1/user", {
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: "Bearer " + match[1]
      }
    });
    if (!userResponse.ok) return reply(res, 401, { error: "Your GoCat session is not valid. Sign in again." });
    const user = await userResponse.json();
    if (!user || !user.id) return reply(res, 401, { error: "Could not verify your GoCat account." });

    let callerName = "A GoCat creator";
    try {
      const profileResponse = await fetch(
        SUPABASE_URL + "/rest/v1/users?id=eq." + encodeURIComponent(user.id) + "&select=username&limit=1",
        {
          headers: {
            apikey: SUPABASE_PUBLISHABLE_KEY,
            Authorization: "Bearer " + match[1]
          }
        }
      );
      if (profileResponse.ok) {
        const profiles = await profileResponse.json();
        if (profiles && profiles[0] && profiles[0].username) {
          callerName = String(profiles[0].username).slice(0, 40);
        }
      }
    } catch (profileError) {
      console.warn("GoCat push caller name lookup failed:", profileError);
    }

    const subscriptionsResponse = await fetch(
      SUPABASE_URL + "/rest/v1/rpc/gocat_get_call_push_subscriptions",
      {
        method: "POST",
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: "Bearer " + match[1],
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ p_invite_id: callId })
      }
    );
    if (!subscriptionsResponse.ok) {
      console.error("GoCat push subscription lookup failed:", subscriptionsResponse.status);
      return reply(res, 502, { error: "GoCat could not look up the recipient's registered call-alert devices." });
    }

    const subscriptions = await subscriptionsResponse.json();
    if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
      return reply(res, 202, { registered: 0, sent: 0, failed: 0, expired: 0 });
    }

    const callType = req.body && req.body.callType === "video" ? "video" : "voice";
    webpush.setVapidDetails("https://gocat.vercel.app/", vapidPublic, vapidPrivate);
    const payload = JSON.stringify({
      title: callerName + " is calling you",
      body: "Incoming " + callType + " call on GoCat. Tap to open and answer.",
      icon: "/gocat-logo.svg",
      badge: "/gocat-logo.svg",
      tag: "gocat-call-" + callId,
      callId,
      callType,
      url: "/"
    });

    // Each browser/device has its own subscription. Send to every subscription
    // registered for the recipient account, not just the first phone or laptop.
    const results = await Promise.allSettled(subscriptions.map(subscription =>
      webpush.sendNotification({
        endpoint: subscription.endpoint,
        keys: {
          p256dh: subscription.p256dh,
          auth: subscription.auth
        }
      }, payload, { TTL: 60, urgency: "high" })
    ));

    const sent = results.filter(result => result.status === "fulfilled").length;
    const failed = results.length - sent;
    const expired = results.filter(result =>
      result.status === "rejected" &&
      result.reason &&
      [404, 410].includes(Number(result.reason.statusCode))
    ).length;
    if (failed) console.warn("GoCat call alert delivery:", { registered: subscriptions.length, sent, failed, expired });
    return reply(res, 202, { registered: subscriptions.length, sent, failed, expired });
  } catch (error) {
    console.error("GoCat push handler failed:", error);
    return reply(res, 500, { error: "The call alert could not be delivered." });
  }
};
