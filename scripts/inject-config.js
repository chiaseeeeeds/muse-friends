// Netlify build step: inject the Supabase URL + anon key (both set as
// Netlify environment variables, never committed to the repo) into the
// two placeholder constants in web/app/app.js AND web/waitlist.js, and
// nothing else. Each file's own `configured` check stays intact
// because it compares against the placeholder strings, which are
// replaced here at build time only. A blanket replace would break
// that check, so only the two exact const lines in each file are
// replaced. If either file's placeholders are missing, fail loudly
// instead of guessing.
const fs = require("fs");
const path = require("path");

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_ANON_KEY;
if (!url || !key) {
  console.error("inject-config: SUPABASE_URL and SUPABASE_ANON_KEY must be set in Netlify environment variables");
  process.exit(1);
}

function inject(relativePath) {
  const file = path.join(__dirname, "..", relativePath);
  let src = fs.readFileSync(file, "utf8");
  const before = src;
  src = src.replace('const SUPABASE_URL = "$SUPABASE_URL";', `const SUPABASE_URL = ${JSON.stringify(url)};`);
  src = src.replace('const SUPABASE_ANON_KEY = "$SUPABASE_ANON_KEY";', `const SUPABASE_ANON_KEY = ${JSON.stringify(key)};`);
  if (src === before || src.includes('const SUPABASE_URL = "$SUPABASE_URL";') || src.includes('const SUPABASE_ANON_KEY = "$SUPABASE_ANON_KEY";')) {
    console.error(`inject-config: placeholder const lines not fully replaced in ${relativePath} — refusing to guess`);
    process.exit(1);
  }
  fs.writeFileSync(file, src);
  console.log(`inject-config: Supabase config injected into ${relativePath}`);
}

inject(path.join("web", "app", "app.js"));
inject(path.join("web", "waitlist.js"));
