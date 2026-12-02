/* GoCat one-to-one WebRTC voice calls.
   Call invitations and SDP/ICE signaling use RLS-protected Postgres rows.
   Audio travels peer-to-peer where network conditions allow. This free STUN-only
   build has no TURN relay, so some restrictive networks may not connect. */
(function () {
  "use strict";

  const $ = id => document.getElementById(id);
  const INVITE_TTL_MS = 60000;
  const CONNECT_TIMEOUT_MS = 25000;
  const INBOX_POLL_MS = 2500;
  const CALL_POLL_MS = 1600;
  // Multiple STUN endpoints improve address discovery. A TURN relay is still
  // needed for some restrictive carrier and corporate networks.
  const ICE_SERVERS = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:global.stun.twilio.com:3478"
    }
  ];

  let inboxChannel = null;
  let inboxUserId = "";
  let inboxPromise = null;
  let inboxPollTimer = null;
  let inboxPollInFlight = false;
  let activeCall = null;
  let incomingInvite = null;
  let overlay = null;
  let durationTimer = null;
  let incomingExpiryTimer = null;
  let ringtoneTimer = null;
  let ringtoneContext = null;
  let acceptingInviteId = "";
  let callPushSubscriptionReady = false;
  let callPushDeviceCount = 0;
  let callPushStateVersion = 0;

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    return hex.slice(0,8) + "-" + hex.slice(8,12) + "-" + hex.slice(12,16) + "-" +
      hex.slice(16,20) + "-" + hex.slice(20);
  }

  function validUuid(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
  }

  function directPeerId() {
    if (typeof currentChatConversationId !== "undefined" && currentChatConversationId) return "";
    return typeof currentChatUserId === "undefined" ? "" : String(currentChatUserId || "");
  }

  function existingDirectThread(peerId) {
    if (!currentUser || !peerId || typeof currentChatMessages === "undefined") return false;
    return currentChatMessages.some(function (message) {
      return message.conversation_id == null && (
        (String(message.sender_id) === String(currentUser.id) && String(message.recipient_id) === String(peerId)) ||
        (String(message.sender_id) === String(peerId) && String(message.recipient_id) === String(currentUser.id))
      );
    });
  }

  function callErrorMessage(error) {
    const rawMessage = String(error && error.message || "").toLowerCase();
    if (error && (error.code === "42501" || /row-level security|permission denied|policy/.test(rawMessage))) {
      return "This call is blocked by privacy settings. With Mutual followers, you both need to follow each other, and both accounts must allow voice calls.";
    }
    if (error && (error.name === "NotAllowedError" || error.name === "PermissionDeniedError")) {
      return "Camera or microphone permission was denied. Allow the requested device access for GoCat and try again.";
    }
    if (error && (error.name === "NotFoundError" || error.name === "DevicesNotFoundError")) {
      return "No camera or microphone was found on this device.";
    }
    if (error && error.name === "NotReadableError") {
      return "Your camera or microphone is being used by another app. Close that app and try again.";
    }
    return error && error.message ? error.message : "The voice call could not be started.";
  }

  function ensureOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.id = "gocatVoiceCallOverlay";
    overlay.className = "gocat-call-overlay";
    overlay.hidden = true;
    overlay.innerHTML =
      '<button class="gocat-call-backdrop" type="button" data-call-dismiss aria-label="Close call window"></button>' +
      '<section class="gocat-call-dialog" role="dialog" aria-modal="true" aria-labelledby="gocatCallTitle">' +
        '<header class="gocat-call-header">' +
          '<button id="gocatCallCloseBtn" class="gocat-call-close" type="button" aria-label="Close call window">×</button>' +
          '<div class="gocat-call-identity">' +
            '<span class="gocat-call-avatar"><img id="gocatCallAvatarImage" alt="" hidden><span id="gocatCallAvatarFallback">G</span></span>' +
            '<div class="gocat-call-heading-copy">' +
              '<span id="gocatCallEyebrow" class="gocat-call-eyebrow">GOCAT PRIVATE CALL</span>' +
              '<h2 id="gocatCallTitle">Voice call</h2>' +
              '<p id="gocatCallSubtitle">One-to-one call</p>' +
            '</div>' +
          '</div>' +
          '<div id="gocatCallStatus" class="gocat-call-status" aria-live="polite">Ready</div>' +
        '</header>' +
        '<div id="gocatCallVideoStage" class="gocat-call-video-stage" hidden>' +
          '<div id="gocatCallVideoPlaceholder" class="gocat-call-video-placeholder">' +
            '<span class="gocat-call-stage-avatar"><img id="gocatCallStageAvatarImage" alt="" hidden><span id="gocatCallStageAvatarFallback">G</span></span>' +
            '<strong id="gocatCallStageName">Waiting for video…</strong>' +
            '<small>Your camera stays off until you accept a video call.</small>' +
          '</div>' +
          '<video id="gocatCallRemoteVideo" class="gocat-call-remote-video" autoplay playsinline hidden></video>' +
          '<video id="gocatCallLocalVideo" class="gocat-call-local-video" autoplay playsinline muted hidden></video>' +
          '<span class="gocat-call-video-shade" aria-hidden="true"></span>' +
        '</div>' +
        '<div id="gocatCallNetworkNote" class="gocat-call-network-note">Calls connect directly when the network allows it. Some networks may need a relay connection.</div>' +
        '<audio id="gocatCallRemoteAudio" autoplay playsinline></audio>' +
        '<footer class="gocat-call-actions">' +
          '<button id="gocatCallAcceptBtn" type="button" class="gocat-call-accept" hidden><span>✓</span><small>Accept</small></button>' +
          '<button id="gocatCallDeclineBtn" type="button" class="gocat-call-decline" hidden><span>✕</span><small>Decline</small></button>' +
          '<button id="gocatCallMuteBtn" type="button" class="gocat-call-control gocat-call-mute" hidden><span>🎙</span><small>Mute</small></button>' +
          '<button id="gocatCallCameraBtn" type="button" class="gocat-call-control gocat-call-camera" hidden><span>📷</span><small>Camera off</small></button>' +
          '<button id="gocatCallFlipBtn" type="button" class="gocat-call-control gocat-call-flip" hidden><span>↻</span><small>Flip</small></button>' +
          '<button id="gocatCallSpeakerBtn" type="button" class="gocat-call-control gocat-call-speaker" hidden><span>🔊</span><small>Speaker</small></button>' +
          '<button id="gocatCallHangupBtn" type="button" class="gocat-call-hangup" hidden><span>☎</span><small>End</small></button>' +
        '</footer>' +
      '</section>';
    document.body.appendChild(overlay);

    $("gocatCallAcceptBtn").addEventListener("click", acceptIncomingCall);
    $("gocatCallDeclineBtn").addEventListener("click", declineIncomingCall);
    $("gocatCallMuteBtn").addEventListener("click", toggleMicrophone);
    $("gocatCallCameraBtn").addEventListener("click", toggleCamera);
    $("gocatCallFlipBtn").addEventListener("click", switchCamera);
    $("gocatCallSpeakerBtn").addEventListener("click", toggleSpeaker);
    $("gocatCallHangupBtn").addEventListener("click", function () {
      endActiveCall("Call ended.", true, true);
    });
    $("gocatCallCloseBtn").addEventListener("click", function () {
      if (activeCall) endActiveCall("Call ended.", true, true);
      else dismissIncomingCall();
    });
    overlay.querySelector("[data-call-dismiss]").addEventListener("click", function () {
      if (activeCall) endActiveCall("Call ended.", true, true);
      else dismissIncomingCall();
    });
    return overlay;
  }

  function setCallAvatar(userId) {
    const user = typeof getUser === "function" ? getUser(userId) : null;
    const name = user && user.username ? user.username : getUsername(userId);
    const picture = user && user.avatar_path && typeof storageURL === "function"
      ? storageURL("profile-avatars", user.avatar_path) : "";
    const pairs = [
      ["gocatCallAvatarImage", "gocatCallAvatarFallback"],
      ["gocatCallStageAvatarImage", "gocatCallStageAvatarFallback"]
    ];
    pairs.forEach(function (pair) {
      const image = $(pair[0]);
      const fallback = $(pair[1]);
      if (fallback) fallback.textContent = String(name || "G").slice(0, 1).toUpperCase();
      if (image) {
        image.hidden = !picture;
        if (picture) image.src = picture;
        else image.removeAttribute("src");
      }
    });
    if ($("gocatCallStageName")) $("gocatCallStageName").textContent = name || "GoCat creator";
  }

  function updateCallMediaStage(call) {
    const root = ensureOverlay();
    const stage = $("gocatCallVideoStage");
    const localVideo = $("gocatCallLocalVideo");
    const remoteVideo = $("gocatCallRemoteVideo");
    const placeholder = $("gocatCallVideoPlaceholder");
    const isVideo = !!call && call.callType === "video";
    root.classList.toggle("is-video-call", isVideo);
    if (stage) stage.hidden = !isVideo;
    if (!isVideo) {
      if (localVideo) { localVideo.pause(); localVideo.srcObject = null; localVideo.hidden = true; }
      if (remoteVideo) { remoteVideo.pause(); remoteVideo.srcObject = null; remoteVideo.hidden = true; }
      if (placeholder) placeholder.hidden = false;
      return;
    }

    if (localVideo && call.localStream) {
      localVideo.srcObject = call.localStream;
      const localTracks = call.localStream.getVideoTracks();
      const cameraOn = localTracks.some(function (track) { return track.enabled && track.readyState === "live"; });
      localVideo.hidden = !cameraOn;
      if (cameraOn) localVideo.play().catch(function () {});
    }
    if (remoteVideo && call.remoteStream) {
      const remoteTracks = call.remoteStream.getVideoTracks();
      const remoteHasVideo = remoteTracks.some(function (track) { return track.readyState === "live"; });
      remoteVideo.srcObject = call.remoteStream;
      remoteVideo.hidden = !remoteHasVideo;
      if (remoteHasVideo) remoteVideo.play().catch(function () {});
      if (placeholder) placeholder.hidden = remoteHasVideo;
    } else if (placeholder) {
      placeholder.hidden = false;
    }
  }

  function setCallOverlay(mode, title, subtitle, status) {
    const root = ensureOverlay();
    root.hidden = false;
    const call = activeCall;
    const invite = incomingInvite;
    const callType = call ? call.callType : (invite && invite.callType) || "audio";
    const remoteUserId = call ? call.remoteUserId : invite ? invite.callerId : "";
    $("gocatCallTitle").textContent = title || (callType === "video" ? "Video call" : "Voice call");
    $("gocatCallSubtitle").textContent = subtitle || "";
    $("gocatCallStatus").textContent = status || "";
    $("gocatCallEyebrow").textContent = callType === "video" ? "GOCAT VIDEO CALL" : "GOCAT VOICE CALL";
    $("gocatCallAcceptBtn").hidden = mode !== "incoming";
    $("gocatCallDeclineBtn").hidden = mode !== "incoming";
    $("gocatCallHangupBtn").hidden = mode === "incoming";
    const controlsVisible = mode === "active" || mode === "connecting";
    $("gocatCallMuteBtn").hidden = !controlsVisible;
    $("gocatCallSpeakerBtn").hidden = !controlsVisible;
    $("gocatCallCameraBtn").hidden = !controlsVisible || callType !== "video";
    $("gocatCallFlipBtn").hidden = !controlsVisible || callType !== "video";
    $("gocatCallNetworkNote").hidden = callType === "video" && (mode === "active" || mode === "connecting");
    root.dataset.mode = mode;
    root.dataset.callType = callType;
    if (remoteUserId) setCallAvatar(remoteUserId);
    updateCallMediaStage(call);
    if (call) {
      syncMuteButton(call);
      if (callType === "video") syncCameraButton(call);
    }
  }

  function setCallStatus(message) {
    if ($("gocatCallStatus")) $("gocatCallStatus").textContent = message;
  }

  function hideCallOverlay() {
    if (overlay) {
      overlay.hidden = true;
      overlay.classList.remove("is-video-call");
    }
    ["gocatCallRemoteAudio", "gocatCallRemoteVideo", "gocatCallLocalVideo"].forEach(function (id) {
      const media = $(id);
      if (!media) return;
      try { media.pause(); } catch {}
      media.srcObject = null;
      media.hidden = true;
    });
    const speaker = $("gocatCallRemoteAudio");
    if (speaker) speaker.muted = false;
  }

  function updateCallButton() {
    const button = $("chatVoiceCallBtn");
    const videoButton = $("chatVideoCallBtn");
    const peerId = directPeerId();
    const enabled = !!currentUser && !!peerId && peerId !== String(currentUser.id) &&
      !activeCall && !incomingInvite;
    [button, videoButton].filter(Boolean).forEach(function (item) { item.disabled = !enabled; });
    if (button) {
      button.title = !peerId
        ? "Open a one-to-one conversation to call"
        : activeCall || incomingInvite
          ? "A call is already active"
          : "Start a private voice call";
    }
    if (videoButton) {
      videoButton.title = !peerId
        ? "Open a one-to-one conversation to video call"
        : activeCall || incomingInvite
          ? "A call is already active"
          : "Start a private video call";
    }
  }

  function subscribeChannel(channel, label, timeoutMs) {
    return new Promise(function (resolve, reject) {
      let settled = false;
      const timeout = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error(label + " timed out. Check your connection and try again."));
      }, Number(timeoutMs) > 0 ? Number(timeoutMs) : 12000);
      channel.subscribe(function (status, error) {
        if (settled) return;
        if (status === "SUBSCRIBED") {
          settled = true;
          clearTimeout(timeout);
          resolve(channel);
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          settled = true;
          clearTimeout(timeout);
          reject(error || new Error("Could not connect to " + label + "."));
        }
      });
    });
  }

  async function connectVoiceInbox() {
    if (!currentUser || !db) return;
    const userId = String(currentUser.id);
    if (inboxChannel && inboxUserId === userId) return;
    if (inboxPromise) return inboxPromise;

    inboxPromise = (async function () {
      if (inboxChannel) {
        try { await db.removeChannel(inboxChannel); } catch {}
        inboxChannel = null;
        inboxUserId = "";
      }
      inboxUserId = userId;
      if (inboxPollTimer) clearInterval(inboxPollTimer);
      inboxPollTimer = setInterval(pollIncomingInvites, INBOX_POLL_MS);

      const channel = db.channel("gocat-call-inbox-" + userId + "-" + uuid());
      channel.on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "gocat_voice_call_invites",
        filter: "callee_id=eq." + userId
      }, function (change) {
        handleInboxInviteChange(change && change.new ? change.new : {}, change && change.old ? change.old : {});
      });
      try {
        await subscribeChannel(channel, "incoming call inbox", 4500);
        inboxChannel = channel;
      } catch (error) {
        console.warn("GoCat live incoming-call subscription unavailable; using database polling:", error.message || error);
        try { await db.removeChannel(channel); } catch {}
      }
      if (!currentUser || String(currentUser.id) !== userId) {
        if (inboxPollTimer) clearInterval(inboxPollTimer);
        inboxPollTimer = null;
        inboxUserId = "";
        if (inboxChannel) {
          try { await db.removeChannel(inboxChannel); } catch {}
          inboxChannel = null;
        }
        return;
      }

      const pending = await db.from("gocat_voice_call_invites")
        .select("id,caller_id,callee_id,status,expires_at,call_type")
        .eq("callee_id", userId)
        .eq("status", "ringing")
        .gt("expires_at", new Date().toISOString())
        .order("created_at", { ascending: false })
        .limit(1);
      if (pending.error) console.warn("GoCat pending calls:", pending.error.message);
      else if (pending.data && pending.data[0]) receiveIncomingInvite(pending.data[0]);
      // Immediately run the fallback once, so a missed Realtime INSERT is caught.
      pollIncomingInvites();
    })();

    try { await inboxPromise; }
    catch (error) {
      console.warn("GoCat call inbox:", error);
      showToast("Incoming calls could not connect. Refresh GoCat to retry.");
    } finally {
      inboxPromise = null;
    }
  }

  async function disconnectVoiceInbox() {
    const channel = inboxChannel;
    inboxChannel = null;
    inboxUserId = "";
    if (inboxPollTimer) clearInterval(inboxPollTimer);
    inboxPollTimer = null;
    if (channel && db) {
      try { await db.removeChannel(channel); } catch {}
    }
  }

  function handleInboxInviteChange(row) {
    if (!row || !row.id) return;
    if (row.status === "ringing") {
      receiveIncomingInvite(row);
      return;
    }
    if (incomingInvite && String(incomingInvite.id) === String(row.id) &&
        ["cancelled", "declined", "ended"].includes(row.status)) {
      dismissIncomingCall();
      showToast(row.status === "cancelled" ? "The caller cancelled the invitation." : "The call invitation ended.");
    } else if (incomingInvite && String(incomingInvite.id) === String(row.id) &&
        row.status === "accepted" && !(activeCall && String(activeCall.id) === String(row.id))) {
      dismissIncomingCall();
      showToast("This call was answered on another device.");
    }
    if (activeCall && String(activeCall.id) === String(row.id)) {
      if (row.status === "declined") {
        endActiveCall("The call was declined.", false, true);
      } else if (row.status === "cancelled" || row.status === "ended") {
        endActiveCall(row.status === "cancelled" ? "The caller cancelled the invitation." : "The call ended.", false, false);
      } else if (row.status === "accepted" && activeCall.role === "caller") {
        activeCall.inviteStatus = "accepted";
        setCallStatus(activeCall.callType === "video" ? "Call accepted · connecting video…" : "Call accepted · connecting audio…");
        if (activeCall.connectTimer) clearTimeout(activeCall.connectTimer);
        activeCall.connectTimer = setTimeout(function () {
          if (activeCall && activeCall.id === row.id && !activeCall.connectedAt) {
            endActiveCall(call.callType === "video" ? "The video connection timed out. Try again." : "The audio connection timed out. Try again.", true, true);
          }
        }, CONNECT_TIMEOUT_MS);
      }
    }
  }



  const CALL_PUSH_PUBLIC_KEY = "BFVF3IzWo-Gy_mv8JqC2M_2Wm9Cboy2Ze-eutFrLM6BNlcOLFOZWaYRp36gHGMR1oNtwcvB7sZoCDN_YihCadOM";

  function updateCallAlertButton() {
    const buttons = [$("gocatEnableCallAlerts"), $("gocatSettingsEnableCallAlerts")].filter(Boolean);
    if (!buttons.length) return;
    const isIOSDevice = /iPhone|iPad|iPod/i.test(navigator.userAgent || "") ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isStandalone = !!navigator.standalone ||
      !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    const iosNeedsHomeScreen = isIOSDevice && !isStandalone;
    const supported = "Notification" in window &&
      "serviceWorker" in navigator && "PushManager" in window;
    const permission = supported ? Notification.permission : "unsupported";
    const permissionGranted = permission === "granted";
    const permissionDenied = permission === "denied";
    const enabled = permissionGranted && callPushSubscriptionReady;
    const deviceSummary = callPushDeviceCount === 0
      ? "No devices are registered for background call alerts on this account yet."
      : callPushDeviceCount + (callPushDeviceCount === 1
        ? " device is registered for background call alerts on this account."
        : " devices are registered for background call alerts on this account.");
    const label = !supported
      ? (iosNeedsHomeScreen ? "Add GoCat to Home Screen" : "Alerts unavailable")
      : enabled
        ? "Call alerts on"
        : permissionDenied
          ? "Fix alert permission"
          : permissionGranted
            ? "Finish call alert setup"
            : "Enable call alerts";
    buttons.forEach(button => {
      // Keep this button clickable when browser permission is blocked, so users
      // can see how to restore it without getting trapped by a disabled control.
      button.disabled = !supported;
      button.innerHTML = (enabled
        ? '<span aria-hidden="true">✓</span>'
        : '<span aria-hidden="true">♧</span>') + '<span>' + label + '</span>';
      button.setAttribute("aria-pressed", String(enabled));
      button.title = enabled
        ? "Background call alerts are saved for this account on this device"
        : permissionDenied
          ? "Notifications are blocked by your browser. Click for steps to allow them again."
          : permissionGranted
            ? "Finish saving this device's call-alert subscription to GoCat"
            : "Allow GoCat notifications while the browser is in the background";
    });

    const help = $("gocatCallAlertHelp");
    if (help) {
      help.textContent = iosNeedsHomeScreen
        ? "On iPhone/iPad, open GoCat in Safari, tap Share, choose Add to Home Screen, then open the GoCat icon. Sign in there and enable call alerts. " + deviceSummary
        : !supported
          ? "This browser does not support background call alerts. Keep GoCat open to receive calls. " + deviceSummary
          : !currentUser
            ? "Sign in to save incoming call alerts to this account."
            : enabled
              ? "This device is enabled. " + deviceSummary + " Alerts must be enabled separately on every phone, tablet and computer."
              : permissionDenied
                ? "Your browser is blocking notifications for GoCat. Click the site controls icon beside the address bar, open Site settings, set Notifications to Allow, then return and tap this button again. " + deviceSummary
                : permissionGranted
                  ? "Notifications are allowed, but this device still needs to be linked. Tap the button to finish setup. " + deviceSummary
                  : "Tap Enable call alerts, then choose Allow in the browser prompt. Repeat on each device you want to ring. " + deviceSummary;
    }
  }

  async function refreshCallPushState() {
    const version = ++callPushStateVersion;
    callPushSubscriptionReady = false;
    callPushDeviceCount = 0;
    updateCallAlertButton();
    if (!currentUser || !db) return;

    try {
      // Count all browsers/devices registered to this GoCat account.
      const countResult = await db.from("gocat_push_subscriptions")
        .select("id", { count: "exact", head: true })
        .eq("user_id", String(currentUser.id));
      if (version !== callPushStateVersion) return;
      if (!countResult.error) callPushDeviceCount = Number(countResult.count || 0);
      else console.warn("GoCat call-alert device count:", countResult.error.message);

      if (!("Notification" in window) || Notification.permission !== "granted" ||
          !navigator.serviceWorker || !("PushManager" in window)) {
        updateCallAlertButton();
        return;
      }

      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();

      // Notification permission belongs to this browser. If it was already
      // granted and its local subscription exists, automatically link it to
      // whichever GoCat account is currently signed in on this device.
      if (!subscription) {
        try {
          subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: base64UrlToBytes(CALL_PUSH_PUBLIC_KEY)
          });
        } catch (subscribeError) {
          console.warn("GoCat could not restore this device's push subscription automatically:", subscribeError);
        }
      }

      if (subscription) {
        const keys = subscription.toJSON().keys || {};
        if (!keys.p256dh || !keys.auth) throw new Error("The browser did not return secure notification keys.");
        const saved = await db.from("gocat_push_subscriptions").upsert({
          user_id: String(currentUser.id),
          endpoint: subscription.endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          updated_at: new Date().toISOString()
        }, { onConflict: "user_id,endpoint" });
        if (saved.error) throw saved.error;
        if (version !== callPushStateVersion) return;
        callPushSubscriptionReady = true;

        const refreshedCount = await db.from("gocat_push_subscriptions")
          .select("id", { count: "exact", head: true })
          .eq("user_id", String(currentUser.id));
        if (version !== callPushStateVersion) return;
        if (!refreshedCount.error) callPushDeviceCount = Number(refreshedCount.count || 0);
      }
    } catch (error) {
      if (version === callPushStateVersion) callPushSubscriptionReady = false;
      console.warn("GoCat call-alert status check:", error);
    }
    if (version === callPushStateVersion) updateCallAlertButton();
  }

  function base64UrlToBytes(value) {
    const padding = "=".repeat((4 - value.length % 4) % 4);
    const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = window.atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
    return bytes;
  }

  async function removeCurrentPushSubscription() {
    callPushStateVersion++;
    callPushSubscriptionReady = false;
    updateCallAlertButton();
    if (!currentUser || !db || !navigator.serviceWorker) return;
    try {
      const registration = await navigator.serviceWorker.getRegistration("/");
      const subscription = await registration?.pushManager?.getSubscription();
      if (!subscription) return;
      const result = await db.from("gocat_push_subscriptions")
        .delete()
        .eq("user_id", String(currentUser.id))
        .eq("endpoint", subscription.endpoint);
      if (result.error) console.warn("GoCat push subscription cleanup:", result.error.message);
    } catch (error) {
      console.warn("GoCat push subscription cleanup:", error);
    }
  }

  async function enableCallNotifications() {
    if (!currentUser || !db) {
      showToast("Sign in to enable incoming call alerts.");
      return;
    }
    if (!("Notification" in window) || !("serviceWorker" in navigator) ||
        !("PushManager" in window)) {
      showToast("This browser does not support background call alerts. Keep GoCat open to receive calls.");
      updateCallAlertButton();
      return;
    }
    if (Notification.permission === "denied") {
      showToast("Notifications are blocked. Click the site controls icon beside the address bar → Site settings → Notifications → Allow, then return to GoCat.");
      updateCallAlertButton();
      return;
    }
    try {
      const permission = Notification.permission === "granted"
        ? "granted" : await Notification.requestPermission();
      updateCallAlertButton();
      if (permission !== "granted") {
        showToast("Call alerts were not enabled. Allow notifications for GoCat in your browser settings.");
        return;
      }

      const registration = await navigator.serviceWorker.ready;
      if (!registration.pushManager) {
        throw new Error("Background notifications are unavailable in this browser.");
      }
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToBytes(CALL_PUSH_PUBLIC_KEY)
        });
      }

      const keys = subscription.toJSON().keys || {};
      if (!keys.p256dh || !keys.auth) {
        throw new Error("The browser did not return secure notification keys.");
      }
      const saved = await db.from("gocat_push_subscriptions").upsert({
        user_id: String(currentUser.id),
        endpoint: subscription.endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        updated_at: new Date().toISOString()
      }, { onConflict: "user_id,endpoint" });
      if (saved.error) throw saved.error;

      await refreshCallPushState();
      showToast("Background call alerts are enabled on this device. Other devices must be enabled separately.");
    } catch (error) {
      console.warn("GoCat web push setup:", error);
      showToast("Could not enable background call alerts: " + (error.message || error));
    }
  }

  async function notifyCallRecipient(inviteId, callType) {
    if (!db || !currentUser || !inviteId) return;
    try {
      const session = await db.auth.getSession();
      const accessToken = session.data?.session?.access_token;
      if (session.error || !accessToken) {
        throw session.error || new Error("Your GoCat login session expired.");
      }
      const response = await fetch("/api/calls/push", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + accessToken
        },
        body: JSON.stringify({ callId: inviteId, callType: callType === "video" ? "video" : "voice" })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "The background call alert could not be sent.");

      if (Number(result.registered || 0) === 0) {
        showToast("No background call-alert device is registered for that account. It can still ring while GoCat is open.");
      } else if (Number(result.sent || 0) === 0) {
        showToast("The background alert could not reach a device. The in-app call is still ringing.");
      } else if (Number(result.sent) < Number(result.registered)) {
        showToast("Call alerts sent to " + result.sent + " of " + result.registered + " registered devices.");
      }
    } catch (error) {
      // Realtime remains the fallback while both people have GoCat open.
      console.warn("GoCat background call alert:", error.message || error);
      showToast("Background call alerts could not be sent. The in-app call is still ringing.");
    }
  }

  function playIncomingTone() {
    if (settings && settings.voiceCallSound === false) return;
    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextConstructor) return;
    try {
      if (!ringtoneContext || ringtoneContext.state === "closed") ringtoneContext = new AudioContextConstructor();
      if (ringtoneContext.state === "suspended") ringtoneContext.resume().catch(function () {});
      const oscillator = ringtoneContext.createOscillator();
      const gain = ringtoneContext.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = 740;
      gain.gain.setValueAtTime(0.0001, ringtoneContext.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.045, ringtoneContext.currentTime + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, ringtoneContext.currentTime + 0.32);
      oscillator.connect(gain);
      gain.connect(ringtoneContext.destination);
      oscillator.start();
      oscillator.stop(ringtoneContext.currentTime + 0.34);
    } catch (error) {
      console.warn("GoCat incoming call sound:", error);
    }
  }

  function stopRingtone() {
    if (ringtoneTimer) clearInterval(ringtoneTimer);
    ringtoneTimer = null;
  }

  function clearIncomingExpiryTimer() {
    if (incomingExpiryTimer) clearTimeout(incomingExpiryTimer);
    incomingExpiryTimer = null;
  }

  function startRingtone() {
    stopRingtone();
    if (settings && settings.voiceCallSound === false) return;
    playIncomingTone();
    ringtoneTimer = setInterval(playIncomingTone, 1700);
  }

  function receiveIncomingInvite(row) {
    if (!currentUser || !validUuid(row.id) || !validUuid(row.caller_id) ||
        !validUuid(row.callee_id) || String(row.callee_id) !== String(currentUser.id) ||
        row.status !== "ringing" || activeCall || incomingInvite) return;
    const expiresAt = new Date(row.expires_at).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;

    incomingInvite = {
      id: String(row.id),
      callerId: String(row.caller_id),
      calleeId: String(row.callee_id),
      callType: row.call_type === "video" ? "video" : "audio",
      expiresAt
    };
    const incomingType = incomingInvite.callType === "video" ? "video" : "voice";
    setCallOverlay("incoming", "Incoming " + incomingType + " call", getUsername(incomingInvite.callerId),
      incomingInvite.callType === "video" ? "Accept to connect your camera and microphone." : "Accept to connect your microphone.");
    startRingtone();
    // The in-app ring is shown here. Web Push is sent by the caller through /api/calls/push.
    incomingExpiryTimer = setTimeout(function () {
      if (incomingInvite && incomingInvite.id === String(row.id)) {
        incomingInvite = null;
        stopRingtone();
        clearIncomingExpiryTimer();
        hideCallOverlay();
        updateCallButton();
        showToast("The call invitation expired.");
      }
    }, Math.max(0, expiresAt - Date.now()));
    updateCallButton();
  }

  function dismissIncomingCall() {
    incomingInvite = null;
    stopRingtone();
    clearIncomingExpiryTimer();
    hideCallOverlay();
    updateCallButton();
  }

  function makeCallRecord(role, inviteRow, remoteUserId) {
    return {
      id: String(inviteRow.id),
      role: role,
      remoteUserId: String(remoteUserId),
      inviteStatus: inviteRow.status || "preparing",
      callType: inviteRow.call_type === "video" ? "video" : "audio",
      cameraFacing: "user",
      localStream: null,
      remoteStream: null,
      peer: null,
      signalChannel: null,
      inviteChannel: null,
      pendingIce: [],
      offerStarted: false,
      connectedAt: 0,
      ringTimer: null,
      connectTimer: null,
      disconnectTimer: null,
      signalPollTimer: null,
      invitePollTimer: null,
      signalPollInFlight: false,
      invitePollInFlight: false,
      processedSignalIds: new Set()
    };
  }

  function callRowChannel(call) {
    return db.channel("gocat-call-row-" + call.id + "-" + uuid())
      .on("postgres_changes", {
        event: "UPDATE",
        schema: "public",
        table: "gocat_voice_call_invites",
        filter: "id=eq." + call.id
      }, function (change) {
        handleInboxInviteChange(change && change.new ? change.new : {}, change && change.old ? change.old : {});
      });
  }

  async function subscribeCallRow(call) {
    const channel = callRowChannel(call);
    try {
      await subscribeChannel(channel, "call status", 4500);
      if (activeCall !== call) {
        await db.removeChannel(channel);
        throw new Error("The call was cancelled.");
      }
      call.inviteChannel = channel;
      return channel;
    } catch (error) {
      if (activeCall !== call) throw error;
      console.warn("GoCat live call-status subscription unavailable; using database polling:", error.message || error);
      try { await db.removeChannel(channel); } catch {}
      return null;
    }
  }

  async function subscribeCallSignals(call) {
    const channel = db.channel("gocat-call-signals-" + call.id + "-" + uuid());
    channel.on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "gocat_voice_call_signals",
      filter: "call_id=eq." + call.id
    }, function (change) {
      dispatchCallSignal(call, change && change.new ? change.new : {});
    });
    try {
      await subscribeChannel(channel, "voice connection", 4500);
      if (activeCall !== call) {
        await db.removeChannel(channel);
        throw new Error("The call was cancelled.");
      }
      call.signalChannel = channel;
      return channel;
    } catch (error) {
      if (activeCall !== call) throw error;
      console.warn("GoCat live voice-signal subscription unavailable; using database polling:", error.message || error);
      try { await db.removeChannel(channel); } catch {}
      return null;
    }
  }

  function dispatchCallSignal(call, row) {
    if (activeCall !== call || !row || String(row.call_id) !== call.id ||
        String(row.sender_id) !== call.remoteUserId) return;
    const signalId = String(row.id || "");
    if (signalId && call.processedSignalIds.has(signalId)) return;
    if (signalId) {
      call.processedSignalIds.add(signalId);
      // Bound memory even if a peer emits an unusually large ICE set.
      if (call.processedSignalIds.size > 300) {
        const oldest = call.processedSignalIds.values().next().value;
        call.processedSignalIds.delete(oldest);
      }
    }
    handleCallSignal(call, row);
  }

  async function pollIncomingInvites() {
    if (!currentUser || !db || inboxPollInFlight || incomingInvite || activeCall ||
        inboxUserId !== String(currentUser.id)) return;
    inboxPollInFlight = true;
    try {
      const pending = await db.from("gocat_voice_call_invites")
        .select("id,caller_id,callee_id,status,expires_at,call_type")
        .eq("callee_id", String(currentUser.id))
        .eq("status", "ringing")
        .gt("expires_at", new Date().toISOString())
        .order("created_at", { ascending: false })
        .limit(1);
      if (pending.error) throw pending.error;
      if (pending.data && pending.data[0]) receiveIncomingInvite(pending.data[0]);
    } catch (error) {
      console.warn("GoCat incoming-call backup check:", error.message || error);
    } finally {
      inboxPollInFlight = false;
    }
  }

  async function pollCallInvite(call) {
    if (activeCall !== call || !currentUser || call.invitePollInFlight) return;
    call.invitePollInFlight = true;
    try {
      const result = await db.from("gocat_voice_call_invites")
        .select("id,caller_id,callee_id,status,expires_at,call_type")
        .eq("id", call.id)
        .maybeSingle();
      if (result.error) throw result.error;
      if (activeCall === call && result.data && result.data.status !== call.inviteStatus) {
        handleInboxInviteChange(result.data);
        if (activeCall === call && result.data.status === "ringing") {
          call.inviteStatus = "ringing";
        }
      }
    } catch (error) {
      console.warn("GoCat call-status backup check:", error.message || error);
    } finally {
      call.invitePollInFlight = false;
    }
  }

  async function pollCallSignals(call) {
    if (activeCall !== call || !currentUser || call.signalPollInFlight) return;
    call.signalPollInFlight = true;
    try {
      const result = await db.from("gocat_voice_call_signals")
        .select("id,call_id,sender_id,signal_type,payload,created_at")
        .eq("call_id", call.id)
        .order("created_at", { ascending: true })
        .limit(100);
      if (result.error) throw result.error;
      (result.data || []).forEach(row => dispatchCallSignal(call, row));
    } catch (error) {
      // Realtime remains the primary path; this is only a delivery fallback.
      console.warn("GoCat call-signal backup check:", error.message || error);
    } finally {
      call.signalPollInFlight = false;
    }
  }

  function startCallPolling(call) {
    if (!call || activeCall !== call) return;
    if (call.invitePollTimer) clearInterval(call.invitePollTimer);
    if (call.signalPollTimer) clearInterval(call.signalPollTimer);
    call.invitePollTimer = setInterval(() => pollCallInvite(call), CALL_POLL_MS);
    call.signalPollTimer = setInterval(() => pollCallSignals(call), CALL_POLL_MS);
    pollCallInvite(call);
    pollCallSignals(call);
  }

  async function insertSignal(call, signalType, data) {
    if (!call || !currentUser) throw new Error("The voice call has closed.");
    const result = await db.from("gocat_voice_call_signals").insert({
      call_id: call.id,
      sender_id: String(currentUser.id),
      signal_type: signalType,
      payload: data || {}
    });
    if (result.error) throw result.error;
  }

  async function getCallMedia(videoEnabled) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Camera and microphone access are not supported in this browser.");
    }
    if (!window.isSecureContext) throw new Error("GoCat calls need a secure HTTPS connection.");
    if (videoEnabled) {
      const cameraPolicy = document.permissionsPolicy || document.featurePolicy;
      if (cameraPolicy && typeof cameraPolicy.allowsFeature === "function" &&
          !cameraPolicy.allowsFeature("camera")) {
        throw new Error("Your browser is still blocking camera access for GoCat. Refresh the page and check the camera permission in site settings.");
      }
    }
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: videoEnabled ? {
        facingMode: { ideal: "user" },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 24, max: 30 }
      } : false
    });
  }

  async function getMicrophone() {
    return getCallMedia(false);
  }

  function applyInitialMute(call) {
    if (settings && settings.voiceCallMuteMicByDefault === true && call.localStream) {
      call.localStream.getAudioTracks().forEach(function (track) { track.enabled = false; });
    }
  }

  function syncMuteButton(call) {
    const button = $("gocatCallMuteBtn");
    if (!button || activeCall !== call) return;
    const isEnabled = !!call.localStream && call.localStream.getAudioTracks().some(function (track) {
      return track.enabled;
    });
    button.classList.toggle("is-off", !isEnabled);
    button.setAttribute("aria-pressed", String(!isEnabled));
    button.innerHTML = (isEnabled ? "<span>🎙</span><small>Mute</small>" : "<span>🔇</span><small>Unmute</small>");
  }

  function syncCameraButton(call) {
    const button = $("gocatCallCameraBtn");
    if (!button || activeCall !== call) return;
    const enabled = !!call.localStream && call.localStream.getVideoTracks().some(function (track) {
      return track.enabled && track.readyState === "live";
    });
    button.classList.toggle("is-off", !enabled);
    button.setAttribute("aria-pressed", String(!enabled));
    button.innerHTML = (enabled ? "<span>📷</span><small>Camera on</small>" : "<span>🚫</span><small>Camera off</small>");
    updateCallMediaStage(call);
  }

  function toggleMicrophone() {
    if (!activeCall || !activeCall.localStream) return;
    const tracks = activeCall.localStream.getAudioTracks();
    if (!tracks.length) return;
    const shouldEnable = tracks.some(function (track) { return !track.enabled; });
    tracks.forEach(function (track) { track.enabled = shouldEnable; });
    syncMuteButton(activeCall);
    setCallStatus(shouldEnable ? "Microphone on" : "Microphone muted");
  }

  function toggleCamera() {
    if (!activeCall || activeCall.callType !== "video" || !activeCall.localStream) return;
    const tracks = activeCall.localStream.getVideoTracks();
    if (!tracks.length) return;
    const shouldEnable = tracks.some(function (track) { return !track.enabled; });
    tracks.forEach(function (track) { track.enabled = shouldEnable; });
    syncCameraButton(activeCall);
    setCallStatus(shouldEnable ? "Camera on" : "Camera off");
  }

  async function switchCamera() {
    const call = activeCall;
    if (!call || call.callType !== "video" || !call.localStream || !navigator.mediaDevices?.getUserMedia) return;
    const button = $("gocatCallFlipBtn");
    if (button) button.disabled = true;
    let replacementStream = null;
    try {
      const nextFacing = call.cameraFacing === "environment" ? "user" : "environment";
      replacementStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: nextFacing }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      const nextTrack = replacementStream.getVideoTracks()[0];
      if (!nextTrack) throw new Error("The selected camera is unavailable.");
      const oldTrack = call.localStream.getVideoTracks()[0];
      if (oldTrack) nextTrack.enabled = oldTrack.enabled;
      const sender = call.peer?.getSenders().find(function (item) {
        return item.track && item.track.kind === "video";
      });
      if (sender) await sender.replaceTrack(nextTrack);
      else if (call.peer) call.peer.addTrack(nextTrack, call.localStream);
      if (oldTrack) {
        call.localStream.removeTrack(oldTrack);
        oldTrack.stop();
      }
      call.localStream.addTrack(nextTrack);
      call.cameraFacing = nextFacing;
      const localVideo = $("gocatCallLocalVideo");
      if (localVideo) {
        localVideo.style.transform = nextFacing === "user" ? "scaleX(-1)" : "none";
        localVideo.srcObject = call.localStream;
        localVideo.hidden = !nextTrack.enabled;
        localVideo.play().catch(function () {});
      }
      syncCameraButton(call);
      setCallStatus(nextFacing === "environment" ? "Rear camera" : "Front camera");
      replacementStream = null;
    } catch (error) {
      console.warn("GoCat camera switch:", error);
      showToast("Could not switch camera: " + (error.message || error));
    } finally {
      if (replacementStream) replacementStream.getTracks().forEach(function (track) { track.stop(); });
      if (button) button.disabled = false;
    }
  }

  function toggleSpeaker() {
    const audio = $("gocatCallRemoteAudio");
    const button = $("gocatCallSpeakerBtn");
    if (!audio || !button) return;
    audio.muted = !audio.muted;
    button.classList.toggle("is-off", audio.muted);
    button.setAttribute("aria-pressed", String(audio.muted));
    button.innerHTML = audio.muted ? "<span>🔇</span><small>Muted</small>" : "<span>🔊</span><small>Speaker</small>";
  }

  function setCallTimer(call) {
    if (durationTimer) clearInterval(durationTimer);
    durationTimer = setInterval(function () {
      if (activeCall !== call || !call.connectedAt) return;
      const elapsed = Math.max(0, Math.floor((Date.now() - call.connectedAt) / 1000));
      const mins = String(Math.floor(elapsed / 60)).padStart(2, "0");
      const secs = String(elapsed % 60).padStart(2, "0");
      setCallStatus("Connected · " + mins + ":" + secs);
    }, 1000);
  }

  function setConnected(call) {
    if (activeCall !== call || call.connectedAt) return;
    call.connectedAt = Date.now();
    if (call.connectTimer) clearTimeout(call.connectTimer);
    if (call.ringTimer) clearTimeout(call.ringTimer);
    setCallOverlay("active", getUsername(call.remoteUserId), call.callType === "video" ? "One-to-one video call" : "One-to-one voice call", "Connected · 00:00");
    syncMuteButton(call);
    setCallTimer(call);
  }

  function createPeer(call) {
    if (typeof RTCPeerConnection === "undefined") {
      throw new Error("Voice calls are not supported in this browser. Update your browser and try again.");
    }
    const peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    call.peer = peer;

    (call.localStream ? call.localStream.getTracks() : []).forEach(function (track) {
      peer.addTrack(track, call.localStream);
    });

    peer.onicecandidate = function (event) {
      if (!event.candidate || activeCall !== call) return;
      insertSignal(call, "ice", event.candidate.toJSON ? event.candidate.toJSON() : event.candidate)
        .catch(function (error) { console.warn("GoCat ICE candidate:", error); });
    };

    peer.ontrack = function (event) {
      if (activeCall !== call) return;
      const stream = event.streams && event.streams[0] ? event.streams[0] : new MediaStream([event.track]);
      call.remoteStream = stream;
      const audio = $("gocatCallRemoteAudio");
      if (audio) {
        audio.srcObject = stream;
        audio.play().catch(function () {
          setCallStatus("Connected. Tap the speaker control if audio does not start.");
        });
      }
      if (call.callType === "video" && stream.getVideoTracks().length) {
        const remoteVideo = $("gocatCallRemoteVideo");
        if (remoteVideo) {
          remoteVideo.srcObject = stream;
          remoteVideo.hidden = false;
          remoteVideo.muted = true;
          remoteVideo.play().catch(function () {});
        }
        if ($("gocatCallVideoPlaceholder")) $("gocatCallVideoPlaceholder").hidden = true;
      }
    };

    peer.onconnectionstatechange = function () {
      if (activeCall !== call) return;
      if (peer.connectionState === "connected") {
        setConnected(call);
      } else if (peer.connectionState === "connecting") {
        setCallStatus(call.callType === "video" ? "Connecting video…" : "Connecting audio…");
      } else if (peer.connectionState === "disconnected") {
        setCallStatus("Connection interrupted · trying to reconnect…");
        if (call.disconnectTimer) clearTimeout(call.disconnectTimer);
        call.disconnectTimer = setTimeout(function () {
          if (activeCall === call && peer.connectionState === "disconnected") {
            endActiveCall("The connection was lost.", true, true);
          }
        }, 10000);
      } else if (peer.connectionState === "failed") {
        endActiveCall("A direct connection failed. Some networks require a TURN relay, which GoCat does not have yet.", true, true);
      }
    };
    return peer;
  }

  async function drainIceQueue(call) {
    if (!call.peer || !call.peer.remoteDescription) return;
    const queued = call.pendingIce.splice(0);
    for (const candidate of queued) {
      try { await call.peer.addIceCandidate(new RTCIceCandidate(candidate)); }
      catch (error) { console.warn("GoCat queued ICE:", error); }
    }
  }

  async function receiveIce(call, candidate) {
    if (!candidate || !call.peer) return;
    if (!call.peer.remoteDescription) {
      call.pendingIce.push(candidate);
      return;
    }
    try { await call.peer.addIceCandidate(new RTCIceCandidate(candidate)); }
    catch (error) { console.warn("GoCat ICE candidate:", error); }
  }

  async function handleCallSignal(call, row) {
    if (activeCall !== call || String(row.call_id) !== call.id ||
        String(row.sender_id) !== call.remoteUserId) return;
    const data = row.payload || {};
    try {
      if (row.signal_type === "ready" && call.role === "caller" && !call.offerStarted) {
        call.offerStarted = true;
        call.inviteStatus = "accepted";
        const offer = await call.peer.createOffer();
        await call.peer.setLocalDescription(offer);
        const local = call.peer.localDescription;
        await insertSignal(call, "offer", local.toJSON ? local.toJSON() : local);
        setCallStatus("Calling " + getUsername(call.remoteUserId) + "…");
        return;
      }
      if (row.signal_type === "offer" && call.role === "callee") {
        await call.peer.setRemoteDescription(data);
        await drainIceQueue(call);
        const answer = await call.peer.createAnswer();
        await call.peer.setLocalDescription(answer);
        const local = call.peer.localDescription;
        await insertSignal(call, "answer", local.toJSON ? local.toJSON() : local);
        setCallStatus(call.callType === "video" ? "Connecting video…" : "Connecting audio…");
        return;
      }
      if (row.signal_type === "answer" && call.role === "caller") {
        await call.peer.setRemoteDescription(data);
        await drainIceQueue(call);
        setCallStatus(call.callType === "video" ? "Connecting video…" : "Connecting audio…");
        return;
      }
      if (row.signal_type === "ice") {
        await receiveIce(call, data);
      }
    } catch (error) {
      console.error("GoCat WebRTC negotiation:", error);
      await endActiveCall("Voice connection failed: " + (error.message || error), true, true);
    }
  }

  async function startOutgoingCall(callType) {
    callType = callType === "video" ? "video" : "audio";
    if (!currentUser || !requireAuth(callType === "video" ? "start video calls" : "start voice calls")) return;
    const remoteId = directPeerId();
    if (!remoteId) return showToast("Open a one-to-one conversation first. Group voice calls are not enabled yet.");
    if (String(remoteId) === String(currentUser.id)) return;
    if (activeCall || incomingInvite) return showToast("Finish the current call before starting another.");

    try {
      const permission = await db.rpc("gocat_can_call_user", { p_target_id: String(remoteId) });
      if (permission.error) {
        console.warn("GoCat call privacy pre-check failed; the invitation RLS policy will make the final decision:", permission.error.message);
      } else if (permission.data !== true) {
        // A client pre-check can be stale while profiles/follows are refreshed.
        // Never block a call solely here: the INSERT policy calls the same
        // server-side rule using the current sender, recipient and preferences.
        console.warn("GoCat call pre-check returned false; trying the authoritative invitation policy.");
      }
    } catch (error) {
      console.warn("GoCat call privacy pre-check failed; server policy remains authoritative:", error.message || error);
    }

    const callId = uuid();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
    const call = {
      id: callId,
      role: "caller",
      remoteUserId: String(remoteId),
      inviteStatus: "preparing",
      callType: callType,
      cameraFacing: "user",
      localStream: null,
      remoteStream: null,
      peer: null,
      signalChannel: null,
      inviteChannel: null,
      pendingIce: [],
      offerStarted: false,
      connectedAt: 0,
      connectTimer: null,
      disconnectTimer: null,
      signalPollTimer: null,
      invitePollTimer: null,
      signalPollInFlight: false,
      invitePollInFlight: false,
      processedSignalIds: new Set()
    };
    activeCall = call;
    updateCallButton();
    setCallOverlay("outgoing", (callType === "video" ? "Video calling " : "Calling ") + getUsername(remoteId), callType === "video" ? "Private one-to-one video call" : "Private one-to-one voice call", callType === "video" ? "Requesting camera and microphone…" : "Requesting microphone permission…");

    try {
      call.localStream = await getCallMedia(callType === "video");
      if (activeCall !== call) {
        call.localStream.getTracks().forEach(function (track) { track.stop(); });
        return;
      }
      applyInitialMute(call);
      const inserted = await db.from("gocat_voice_call_invites").insert({
        id: callId,
        caller_id: String(currentUser.id),
        callee_id: String(remoteId),
        status: "preparing",
        call_type: callType,
        expires_at: expiresAt
      }).select("id,caller_id,callee_id,status,expires_at,call_type").single();
      if (inserted.error) throw inserted.error;

      await subscribeCallRow(call);
      await subscribeCallSignals(call);
      createPeer(call);
      startCallPolling(call);

      const ring = await db.from("gocat_voice_call_invites")
        .update({ status: "ringing" })
        .eq("id", callId)
        .eq("caller_id", String(currentUser.id))
        .eq("status", "preparing")
        .select("id,status")
        .maybeSingle();
      if (ring.error) throw ring.error;
      if (!ring.data || ring.data.status !== "ringing") {
        throw new Error("The invitation could not be sent. Reopen the conversation and try calling again.");
      }
      call.inviteStatus = "ringing";
      notifyCallRecipient(call.id, call.callType);
      call.ringTimer = setTimeout(function () {
        if (activeCall === call && call.inviteStatus === "ringing") {
          endActiveCall("No answer. The person may be offline, busy, or unable to answer.", true, true);
        }
      }, INVITE_TTL_MS);
      setCallStatus("Ringing " + getUsername(remoteId) + "…");
    } catch (error) {
      console.warn("GoCat outgoing voice call:", error);
      await endActiveCall("", true, false);
      showToast(callErrorMessage(error));
    }
  }

  async function acceptIncomingCall() {
    const invite = incomingInvite;
    if (!invite || !currentUser || acceptingInviteId === String(invite.id)) return;
    if (invite.expiresAt <= Date.now()) {
      dismissIncomingCall();
      return showToast("That call invitation has expired.");
    }
    if (activeCall) return showToast("Finish your current call first.");

    acceptingInviteId = String(invite.id);
    const acceptButton = $("gocatCallAcceptBtn");
    const declineButton = $("gocatCallDeclineBtn");
    if (acceptButton) acceptButton.disabled = true;
    if (declineButton) declineButton.disabled = true;
    setCallOverlay("incoming", "Incoming " + (invite.callType === "video" ? "video" : "voice") + " call", getUsername(invite.callerId),
      invite.callType === "video" ? "Allow camera and microphone access to answer." : "Allow microphone access to answer this call.");

    let stream = null;
    let call = null;
    let acceptedOnServer = false;
    try {
      // Keep the invitation ringing until microphone permission and call setup succeed.
      // A setup error must not be mistaken for an explicit user decline.
      stream = await getCallMedia(invite.callType === "video");
      if (!incomingInvite || String(incomingInvite.id) !== String(invite.id) ||
          invite.expiresAt <= Date.now()) {
        stream.getTracks().forEach(track => track.stop());
        stream = null;
        if (invite.expiresAt <= Date.now()) {
          dismissIncomingCall();
          showToast("That call invitation expired before it could be answered.");
        }
        return;
      }

      call = makeCallRecord("callee", { id: invite.id, status: "ringing", call_type: invite.callType }, invite.callerId);
      call.localStream = stream;
      stream = null;
      activeCall = call;
      updateCallButton();
      applyInitialMute(call);

      await subscribeCallRow(call);
      await subscribeCallSignals(call);
      createPeer(call);

      // A 204 response alone does not prove a row changed. Verify acceptance.
      const accepted = await db.from("gocat_voice_call_invites")
        .update({ status: "accepted" })
        .eq("id", call.id)
        .eq("callee_id", String(currentUser.id))
        .eq("status", "ringing")
        .select("id,status")
        .maybeSingle();
      if (accepted.error) throw accepted.error;
      if (!accepted.data || accepted.data.status !== "accepted") {
        throw new Error("This invitation is no longer ringing. The caller may have cancelled it or answered elsewhere.");
      }

      acceptedOnServer = true;
      call.inviteStatus = "accepted";
      incomingInvite = null;
      stopRingtone();
      clearIncomingExpiryTimer();
      setCallOverlay("connecting", "Connecting to " + getUsername(call.remoteUserId),
        call.callType === "video" ? "Private one-to-one video call" : "Private one-to-one voice call",
        call.callType === "video" ? "Preparing the video connection…" : "Preparing the secure audio connection…");
      startCallPolling(call);
      await insertSignal(call, "ready", {});
      call.connectTimer = setTimeout(function () {
        if (activeCall === call && !call.connectedAt) {
          endActiveCall(call.callType === "video" ? "The video connection timed out. Try again." : "The audio connection timed out. Try again.", true, true);
        }
      }, CONNECT_TIMEOUT_MS);
      setCallStatus("Waiting for the other person…");
    } catch (error) {
      console.warn("GoCat accepting voice call:", error);
      if (call && activeCall === call) {
        await endActiveCall("", acceptedOnServer, false);
      } else if (stream) {
        stream.getTracks().forEach(track => track.stop());
      }

      if (!acceptedOnServer && invite.expiresAt > Date.now()) {
        incomingInvite = invite;
        stopRingtone();
        clearIncomingExpiryTimer();
        setCallOverlay("incoming", "Incoming " + (invite.callType === "video" ? "video" : "voice") + " call", getUsername(invite.callerId),
          "Could not answer yet. Fix the issue and tap Accept to retry.");
        updateCallButton();
      } else {
        dismissIncomingCall();
      }
      showToast(callErrorMessage(error));
    } finally {
      acceptingInviteId = "";
      if (incomingInvite && String(incomingInvite.id) === String(invite.id)) {
        if (acceptButton) acceptButton.disabled = false;
        if (declineButton) declineButton.disabled = false;
      }
    }
  }

  async function declineIncomingCall() {
    const invite = incomingInvite;
    if (!invite || !currentUser || acceptingInviteId === String(invite.id)) return;
    incomingInvite = null;
    stopRingtone();
    clearIncomingExpiryTimer();
    hideCallOverlay();
    updateCallButton();
    const result = await db.from("gocat_voice_call_invites")
      .update({ status: "declined" })
      .eq("id", invite.id)
      .eq("callee_id", String(currentUser.id))
      .eq("status", "ringing");
    if (result.error) showToast("Could not decline the call: " + result.error.message);
  }

  async function endActiveCall(message, notifyPeer, showNotice) {
    const call = activeCall;
    activeCall = null;
    if (durationTimer) clearInterval(durationTimer);
    durationTimer = null;
    stopRingtone();

    if (call) {
      if (call.ringTimer) clearTimeout(call.ringTimer);
      if (call.connectTimer) clearTimeout(call.connectTimer);
      if (call.disconnectTimer) clearTimeout(call.disconnectTimer);
      if (call.signalPollTimer) clearInterval(call.signalPollTimer);
      if (call.invitePollTimer) clearInterval(call.invitePollTimer);

      if (notifyPeer && call.inviteStatus) {
        const endStatus = call.inviteStatus === "accepted" ? "ended" :
          call.role === "caller" ? "cancelled" : null;
        if (endStatus) {
          const result = await db.from("gocat_voice_call_invites")
            .update({ status: endStatus })
            .eq("id", call.id)
            .eq("status", call.inviteStatus);
          if (result.error) console.warn("GoCat update call status:", result.error.message);
        }
      }
      if (call.peer) {
        try { call.peer.ontrack = null; call.peer.onicecandidate = null; call.peer.close(); } catch {}
      }
      if (call.localStream) call.localStream.getTracks().forEach(function (track) {
        try { track.stop(); } catch {}
      });
      if (call.signalChannel && db) {
        try { await db.removeChannel(call.signalChannel); } catch {}
      }
      if (call.inviteChannel && db) {
        try { await db.removeChannel(call.inviteChannel); } catch {}
      }
    }
    incomingInvite = null;
    hideCallOverlay();
    updateCallButton();
    if (showNotice && message) showToast(message);
  }

  function dismissRemoteEndedCall(row) {
    if (!activeCall || String(activeCall.id) !== String(row.id)) return;
    const message = row.status === "declined" ? "The call was declined." :
      row.status === "cancelled" ? "The caller cancelled the invitation." : "The call ended.";
    endActiveCall(message, false, row.status !== "cancelled");
  }

  function updateSettings() {
    if (settings && settings.voiceCallSound === false) {
      if (ringtoneTimer) clearInterval(ringtoneTimer);
      ringtoneTimer = null;
    } else if (incomingInvite && !ringtoneTimer) {
      startRingtone();
    }
  }

  async function cleanupAppSession() {
    await removeCurrentPushSubscription();
    if (activeCall) await endActiveCall("", true, false);
    else dismissIncomingCall();
    await disconnectVoiceInbox();
  }

  function bindUI() {
    ensureOverlay();
    $("chatVoiceCallBtn")?.addEventListener("click", function () { startOutgoingCall("audio"); });
    $("chatVideoCallBtn")?.addEventListener("click", function () { startOutgoingCall("video"); });
    $("gocatEnableCallAlerts")?.addEventListener("click", enableCallNotifications);
    $("gocatSettingsEnableCallAlerts")?.addEventListener("click", enableCallNotifications);
    updateCallAlertButton();
    refreshCallPushState();
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) {
        pollIncomingInvites();
        refreshCallPushState();
        if (incomingInvite) updateCallButton();
      }
    });
    window.addEventListener("focus", function () {
      if (currentUser) {
        if (inboxUserId !== String(currentUser.id) || !inboxChannel) connectVoiceInbox();
        else pollIncomingInvites();
      }
    });
    window.addEventListener("online", function () {
      if (currentUser) connectVoiceInbox();
    });

    const title = $("chatTitle");
    if (title && "MutationObserver" in window) {
      new MutationObserver(updateCallButton).observe(title, {
        childList: true, subtree: true, characterData: true
      });
    }
    const messages = $("chatMessages");
    if (messages && "MutationObserver" in window) {
      new MutationObserver(updateCallButton).observe(messages, { childList: true, subtree: true });
    }

    document.addEventListener("click", function (event) {
      if (event.target.closest("#logoutBtn,#settingsLogout")) cleanupAppSession();
    }, true);

    window.addEventListener("pagehide", function () {
      if (activeCall && activeCall.localStream) {
        activeCall.localStream.getTracks().forEach(function (track) {
          try { track.stop(); } catch {}
        });
      }
    });

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", function (event) {
        if (event.data?.type === "GOCAT_OPEN_INCOMING_CALL" && currentUser) {
          pollIncomingInvites();
          window.setTimeout(pollIncomingInvites, 650);
        }
      });
    }

    if (db && db.auth && typeof db.auth.onAuthStateChange === "function") {
      db.auth.onAuthStateChange(function (event) {
        if (event === "SIGNED_IN") {
          connectVoiceInbox();
          refreshCallPushState();
        }
        if (event === "SIGNED_OUT") cleanupAppSession();
      });
    }

    if (typeof window.startGoCat === "function") {
      const originalStart = window.startGoCat;
      window.startGoCat = async function () {
        const result = await originalStart.apply(this, arguments);
        if (currentUser) {
          await connectVoiceInbox();
          await refreshCallPushState();
        }
        updateCallButton();
        return result;
      };
    }
    if (typeof window.startGuestGoCat === "function") {
      const originalGuest = window.startGuestGoCat;
      window.startGuestGoCat = async function () {
        await cleanupAppSession();
        const result = await originalGuest.apply(this, arguments);
        updateCallButton();
        return result;
      };
    }

    if (currentUser) {
      connectVoiceInbox();
      refreshCallPushState();
    }
    updateCallButton();
  }

  window.GoCatVoiceCalls = {
    start: startOutgoingCall,
    refreshButton: updateCallButton,
    end: function () { endActiveCall("Call ended.", true, true); },
    updateSettings: updateSettings,
    checkIncoming: pollIncomingInvites,
    updateNotificationButton: updateCallAlertButton
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bindUI, { once: true });
  else bindUI();
})();