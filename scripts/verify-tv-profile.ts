/* Quick verification harness for getTvProfile() — run with: npx tsx scripts/verify-tv-profile.ts */

const cases: Array<{ name: string; ua: string; search: string; expect: string }> = [
  {
    name: 'LG webOS 4.x (2018, Chrome 53)',
    ua: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/53.0.2785.34 Safari/537.36 WebAppManager',
    search: '',
    expect: 'stable',
  },
  {
    name: 'LG webOS 22 (2022, Chrome 87)',
    ua: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36 WebAppManager',
    search: '',
    expect: 'stable',
  },
  {
    name: 'LG webOS 24 (2024, Chrome 108)',
    ua: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.5359.211 Safari/537.36 WebAppManager',
    search: '',
    expect: 'full',
  },
  {
    name: 'LG webOS 25 (2025, Chrome 120)',
    ua: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.270 Safari/537.36 WebAppManager',
    search: '',
    expect: 'full',
  },
  {
    name: 'webOS 2.x (2015, WebKit only, no Chrome token)',
    ua: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/538.2 (KHTML, like Gecko) Large Screen WebAppManager Safari/538.2',
    search: '',
    expect: 'stable',
  },
  {
    name: 'Samsung Tizen 5.5 (2020, Chrome 76)',
    ua: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 5.5) AppleWebKit/537.36 (KHTML, like Gecko) Version/5.5 TV Safari/537.36 Chrome/76.0.3809.146',
    search: '',
    expect: 'stable',
  },
  {
    name: 'Fire TV Stick (new Silk, Chrome 130)',
    ua: 'Mozilla/5.0 (Linux; Android 11; AFTKA) AppleWebKit/537.36 (KHTML, like Gecko) Silk/130.2 like Chrome/130.0.6723.0 Safari/537.36 Fire TV',
    search: '',
    expect: 'full',
  },
  {
    name: 'Google Streamer / CrKey (Chrome 132)',
    ua: 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 CrKey/1.56',
    search: '',
    expect: 'full',
  },
  {
    name: 'Desktop Chrome 131',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    search: '',
    expect: 'full',
  },
  {
    name: 'Desktop Firefox (no Chrome token — must NOT be stable)',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
    search: '',
    expect: 'full',
  },
  {
    name: 'Desktop Chrome with ?profile=stable override',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    search: '?profile=stable',
    expect: 'stable',
  },
  {
    name: 'Old webOS with ?profile=full override (user forces full)',
    ua: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/53.0.2785.34 Safari/537.36 WebAppManager',
    search: '?profile=full',
    expect: 'full',
  },
];

function makeStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

async function main() {
  let pass = 0;
  let fail = 0;
  for (const c of cases) {
    // Fresh globals per case (localStorage must not leak overrides between cases)
    (globalThis as any).window = {
      location: { search: c.search, href: `http://localhost/tv${c.search}` },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: c.ua },
      configurable: true,
    });
    (globalThis as any).localStorage = makeStorage();

    // Re-import fresh each time not needed — getTvProfile reads globals at call time
    const { getTvProfile, isStableTvProfile } = await import('../src/lib/utils');
    const info = getTvProfile();
    const stableHelper = isStableTvProfile();
    const helperOk = stableHelper === (info.profile === 'stable');
    const ok = info.profile === c.expect && helperOk;
    if (ok) pass++;
    else fail++;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${c.name}\n      -> profile=${info.profile} platform=${info.platform} engine=${info.engineMajor} override=${info.override} helperAgrees=${helperOk} (expected ${c.expect})`
    );
  }

  // Override persistence: visit with ?profile=stable, then revisit with no param
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    },
    configurable: true,
  });
  const storage = makeStorage();
  (globalThis as any).localStorage = storage;
  (globalThis as any).window = { location: { search: '?profile=stable', href: 'http://localhost/tv?profile=stable' } };
  const { getTvProfile } = await import('../src/lib/utils');
  getTvProfile(); // sets localStorage
  (globalThis as any).window = { location: { search: '', href: 'http://localhost/tv' } };
  const after = getTvProfile();
  const persistOk = after.profile === 'stable' && after.override === true;
  if (persistOk) pass++;
  else fail++;
  console.log(`${persistOk ? 'PASS' : 'FAIL'}  Override persists via localStorage after reload -> ${after.profile}`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main();
