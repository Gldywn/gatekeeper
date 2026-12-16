{
  const paths = document.currentScript.dataset.paths.split(" ");
  function beforeSend(event) {
    try {
      if (
        document.getElementById("analytics-off")?.checked ||
        localStorage.getItem("analytics-off")
      ) {
        return null;
      }
      // The SDK exposes the page URL for redaction, but not the incoming referrer.
      if (document.referrer && document.referrer !== `${new URL(document.referrer).origin}/`) {
        return null;
      }
      const url = new URL(event.url, location.origin);
      if (url.origin !== location.origin) return null;
      if (url.pathname !== "/" && !paths.includes(url.pathname.replace(/^\/|\/$/g, "")))
        return null;
      return { ...event, url: location.origin + url.pathname };
    } catch {
      return null;
    }
  }
  window.webAnalyticsBeforeSend = beforeSend;
  window.speedInsightsBeforeSend = beforeSend;
}
