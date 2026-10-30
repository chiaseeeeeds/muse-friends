// Netlify build step: inject the Supabase URL + anon key (both set as
// Netlify environment variables, never committed to the repo) into the
// PWA's two placeholder constants, and nothing else. The PWA's own
// `configured` check stays intact because it compares against the
// placeholder strings, which are replaced here at build time only.
const fs = require("fs");
const path = require("path");
const file = path.join(__dirname, "..", "web", "app.js");
let src = fs.readFileSync(file, "utf8");
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_ANON_KEY;
if (!url || !key) {
  console.error("inject-config: SUPABASE_URL and SUPABASE_ANON_KEY must be set in Netlify environment variables");
  process.exit(1);
}
const before = src;
src = src.replace('const SUPABASE_URL = "$SUPABASE_URL";', `const SUPABASE_URL = ${JSON.stringify(url)};`);
src = src.replace('const SUPABASE_ANON_KEY = "$SUPABASE_ANON_KEY";', `const SUPABASE_ANON_KEY = ${JSON.stringify(key)};`);
if (src === before) {
  console.error("inject-config: placeholders not found in web/app.js — refusing to guess");
  process.exit(1);
}
fs.writeFileSync(file, src);
console.log("inject-config: Supabase config injected into web/app.js");
