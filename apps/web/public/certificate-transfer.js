// Keep the fragment out of authentication redirects and HTTP access logs.
const action = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
if (/^(transfer|certificate=[A-Za-z0-9_-]{43})$/.test(action)) {
  sessionStorage.setItem("nileo.fiscal.transfer", action);
  location.replace("/admin/settings?section=invoicing");
}
