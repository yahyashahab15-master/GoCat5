(function(){
"use strict";

let installPrompt = null;
const isInstalled = () =>
  !!(window.matchMedia?.("(display-mode: standalone)")?.matches ||
     window.matchMedia?.("(display-mode: fullscreen)")?.matches ||
     navigator.standalone === true);

if (isInstalled()) document.body.classList.add("gocat-installed-app");

const button = document.createElement("button");
button.type = "button";
button.className = "gocat-install-btn";
button.id = "gocatInstallBtn";
button.setAttribute("data-gocat-install", "");
button.setAttribute("aria-label", "Install GoCat");
button.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 18v3h16v-3"/></svg><span>Install GoCat</span>';
button.hidden = isInstalled();

function mount(){
  const actions = document.querySelector(".topbar-actions");
  if(actions && !button.isConnected) actions.insertBefore(button, actions.firstChild);
}
if(document.readyState === "loading") document.addEventListener("DOMContentLoaded",mount,{once:true});
else mount();

window.GoCatInstall = {
  isInstalled,
  canPrompt: () => !!installPrompt,
  async prompt(){
    if(isInstalled()) return {available:false, installed:true};
    if(!installPrompt) return {available:false};
    const promptEvent = installPrompt;
    installPrompt = null;
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if(choice?.outcome === "accepted") button.hidden = true;
    return {available:true, outcome:choice?.outcome || "dismissed"};
  }
};

window.addEventListener("beforeinstallprompt",function(event){
  event.preventDefault();
  installPrompt = event;
  mount();
  button.hidden = false;
});
window.addEventListener("appinstalled",function(){
  button.hidden = true;
  installPrompt = null;
  document.body.classList.add("gocat-installed-app");
});

if("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")){
  window.addEventListener("load",function(){
    navigator.serviceWorker.register("/sw.js",{updateViaCache:"none"})
      .then(function(registration){return registration.update();})
      .catch(function(error){console.warn("GoCat offline support could not update:",error);});
  });
}

const status=document.createElement("div");
status.className="gocat-offline-status";
status.setAttribute("role","status");
status.setAttribute("aria-live","polite");
document.addEventListener("DOMContentLoaded",function(){
  if(!status.isConnected) document.body.appendChild(status);
});
function updateConnection(){
  if(!status.isConnected) document.body.appendChild(status);
  status.textContent=navigator.onLine
    ?"You're back online."
    :"You're offline. Cached GoCat pages may still open; live feeds and uploads need internet.";
  status.classList.add("is-visible");
  clearTimeout(updateConnection.timer);
  updateConnection.timer=setTimeout(()=>status.classList.remove("is-visible"),4200);
}
window.addEventListener("offline",updateConnection);
window.addEventListener("online",updateConnection);
})();