/* GoCat legacy thumbnail repair.
   Existing uploads had no thumbnail_path stored. This lets the signed-in
   creator (or GoCat admin) generate small preview images and save the URL. */
(function () {
  "use strict";

  const MAX_THUMB_WIDTH = 640;
  const MAX_THUMB_HEIGHT = 640;
  let running = false;

  const $ = id => document.getElementById(id);

  function allowedVideos() {
    if (typeof videos === "undefined" || !Array.isArray(videos)) return [];
    return videos.filter(video =>
      !video.thumbnail_path &&
      (typeof isGoCatAdmin !== "undefined" && isGoCatAdmin
        ? true
        : typeof isOwnContent === "function" && isOwnContent(video.owner_id))
    );
  }

  function setStatus(message) {
    const status = $("gocatThumbnailRepairStatus");
    const homeStatus = $("gocatThumbnailRepairHomeStatus");
    if (status) status.textContent = message;
    if (homeStatus) homeStatus.textContent = message;
  }

  function refreshButton() {
    const count = allowedVideos().length;
    const button = $("gocatThumbnailRepairBtn");
    if (button) {
      button.hidden = count === 0;
      button.disabled = running;
      button.textContent = running
        ? "Generating thumbnails…"
        : "Generate missing thumbnails (" + count + ")";
    }

    const home = $("gocatThumbnailRepairHome");
    const homeButton = $("gocatThumbnailRepairHomeBtn");
    if (home) {
      home.hidden = count === 0 || !currentUser;
      if (homeButton) {
        homeButton.disabled = running;
        homeButton.textContent = running
          ? "Generating…"
          : "Generate thumbnails (" + count + ")";
      }
    }
  }

  function mountHome() {
    const anchor = document.querySelector("#page-home .chips-bar");
    if (!anchor || $("gocatThumbnailRepairHome")) return;
    const wrap = document.createElement("div");
    wrap.id = "gocatThumbnailRepairHome";
    wrap.className = "gocat-thumbnail-repair-home";
    wrap.hidden = true;
    wrap.innerHTML =
      '<div><p><strong>Missing video thumbnails</strong></p>' +
      '<p class="gocat-thumbnail-repair-home-status" id="gocatThumbnailRepairHomeStatus" role="status" aria-live="polite"></p></div>' +
      '<button type="button" class="soft-btn" id="gocatThumbnailRepairHomeBtn">Generate thumbnails</button>';
    anchor.insertAdjacentElement("afterend", wrap);
    $("gocatThumbnailRepairHomeBtn")?.addEventListener("click", repairMissingThumbnails);
  }

  function mount() {
    const heading = document.querySelector("#page-studio .page-title-row");
    if (!heading || $("gocatThumbnailRepairBtn")) return;

    const button = document.createElement("button");
    button.type = "button";
    button.id = "gocatThumbnailRepairBtn";
    button.className = "soft-btn gocat-thumbnail-repair-btn";
    button.textContent = "Generate missing thumbnails";
    const status = document.createElement("p");
    status.id = "gocatThumbnailRepairStatus";
    status.className = "gocat-thumbnail-repair-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");

    const uploadButton = heading.querySelector("button");
    if (uploadButton) uploadButton.insertAdjacentElement("beforebegin", button);
    else heading.appendChild(button);
    heading.insertAdjacentElement("afterend", status);

    button.addEventListener("click", repairMissingThumbnails);
    refreshButton();
  }

  function waitForMedia(video, eventName, timeoutMs, isReady = null) {
    return new Promise((resolve, reject) => {
      if (typeof isReady === "function" && isReady()) return resolve();
      let finished = false;
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener(eventName, success);
        video.removeEventListener("error", failure);
      };
      const done = callback => {
        if (finished) return;
        finished = true;
        cleanup();
        callback();
      };
      const success = () => done(resolve);
      const failure = () => done(() => reject(new Error("The browser could not read this video.")));
      const timer = setTimeout(() => done(() => reject(new Error("Video preview timed out."))), timeoutMs);
      video.addEventListener(eventName, success, { once: true });
      video.addEventListener("error", failure, { once: true });
      if (typeof isReady === "function" && isReady()) done(resolve);
    });
  }

  async function captureThumbnail(videoUrl) {
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";

    try {
      const metadata = waitForMedia(video, "loadedmetadata", 15000, () => video.readyState >= 1 && video.videoWidth > 0);
      video.src = videoUrl;
      video.load();
      await metadata;

      const sourceWidth = video.videoWidth;
      const sourceHeight = video.videoHeight;
      if (!sourceWidth || !sourceHeight) throw new Error("Video dimensions are unavailable.");

      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const sampleTime = duration > 0 ? Math.min(1, Math.max(0, duration - 0.08)) : 0;
      if (sampleTime > 0.05) {
        const seeked = waitForMedia(video, "seeked", 12000, () => Math.abs(video.currentTime - sampleTime) < 0.04 && video.readyState >= 2);
        video.currentTime = sampleTime;
        await seeked;
      }
      if (video.readyState < 2) await waitForMedia(video, "loadeddata", 12000, () => video.readyState >= 2);

      const scale = Math.min(1, MAX_THUMB_WIDTH / sourceWidth, MAX_THUMB_HEIGHT / sourceHeight);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(sourceWidth * scale));
      canvas.height = Math.max(1, Math.round(sourceHeight * scale));
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) throw new Error("The browser could not prepare a thumbnail.");
      context.drawImage(video, 0, 0, canvas.width, canvas.height);

      const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.82));
      if (!blob || !blob.size) throw new Error("The thumbnail image was empty.");
      return new File([blob], "gocat-thumbnail.jpg", {
        type: "image/jpeg",
        lastModified: Date.now()
      });
    } finally {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
  }
  async function uploadThumbnail(file, video) {
    const safeId = String(video.id).replace(/[^a-zA-Z0-9_-]/g, "");
    const fallbackPath = String(currentUser.id) + "/thumbnails/" + safeId + ".jpg";

    if (!window.GoCatMedia?.uploadOrFallback) {
      const result = await db.storage.from("videos").upload(fallbackPath, file, {
        upsert: true,
        contentType: "image/jpeg",
        cacheControl: "31536000"
      });
      if (result.error) throw result.error;
      return { provider: "supabase", path: result.data?.path || fallbackPath };
    }

    return window.GoCatMedia.uploadOrFallback(file, { purpose: "post" }, async () => {
      const result = await db.storage.from("videos").upload(fallbackPath, file, {
        upsert: true,
        contentType: "image/jpeg",
        cacheControl: "31536000"
      });
      if (result.error) throw result.error;
      return { provider: "supabase", path: result.data?.path || fallbackPath };
    });
  }

  async function saveThumbnail(video, file) {
    const asset = await uploadThumbnail(file, video);
    const storedPath = asset.provider === "vercel-blob" ? asset.url : asset.path;
    if (!storedPath) throw new Error("The thumbnail uploaded without a saved path.");

    const update = await db.from("videos")
      .update({ thumbnail_path: storedPath })
      .eq("id", video.id)
      .select("id,thumbnail_path")
      .maybeSingle();
    if (update.error) throw update.error;
    if (!update.data) {
      throw new Error("GoCat did not allow this account to update this video's thumbnail.");
    }
    video.thumbnail_path = update.data.thumbnail_path;
  }

  async function repairMissingThumbnails() {
    if (running) return;
    if (typeof currentUser === "undefined" || !currentUser || !db) {
      if (typeof requireAuth === "function") requireAuth("repair video thumbnails");
      return;
    }

    const queue = allowedVideos();
    if (!queue.length) {
      setStatus("All videos you can manage already have thumbnails.");
      refreshButton();
      return;
    }

    running = true;
    const button = $("gocatThumbnailRepairBtn");
    if (button) { button.disabled = true; button.hidden = false; button.textContent = "Generating…"; }
    let success = 0, failed = 0;
    const failures = [];
    const total = queue.length;
    refreshButton();

    for (let index = 0; index < total; index++) {
      const video = queue[index];
      setStatus("Creating thumbnail " + (index + 1) + " of " + total + ": " + (video.title || "Untitled video"));
      try {
        const file = await captureThumbnail(getVideoURL(video.storage_path));
        await saveThumbnail(video, file);
        success++;
      } catch (error) {
        failed++;
        const reason = String(error?.message || error || "Unknown thumbnail error");
        failures.push((video.title || "Untitled video") + ": " + reason);
        console.warn("GoCat thumbnail repair failed for video", video.id, error);
      }
    }

    running = false;
    if (success && typeof renderEverything === "function") renderEverything();
    const summary = success + " thumbnail(s) created" +
      (failed ? "; " + failed + " failed. First error: " + (failures[0] || "Unknown error") : ".");
    setStatus(summary);
    refreshButton();
  }

  function boot() {
    mount();
    mountHome();
    refreshButton();

    if ("MutationObserver" in window) {
      const studioContent = $("studioContent");
      if (studioContent) {
        const studioObserver = new MutationObserver(refreshButton);
        studioObserver.observe(studioContent, { childList: true, subtree: true });
      }

      const homeFeed = $("homeFeed");
      if (homeFeed) {
        const homeObserver = new MutationObserver(refreshButton);
        homeObserver.observe(homeFeed, { childList: true, subtree: true });
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
  window.GoCatThumbnailRepair = { repairMissingThumbnails };
})();