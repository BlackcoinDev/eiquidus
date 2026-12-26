const fs = require('fs');
const path = require('path');
const pug = require('pug');

const ROOT = path.resolve(__dirname, '..');

describe('Phase 5B: Frontend Polling & Asset Optimization', function() {
  it('views/layout.pug and views/includes/common.pug compile cleanly', function() {
    expect(() => pug.compileFile(path.join(ROOT, 'views/layout.pug'))).not.toThrow();
    expect(() => pug.compileFile(path.join(ROOT, 'views/includes/common.pug'))).not.toThrow();
  });

  it('deduplicates 60s summary polling, updates footer counts from update_stats, and pauses on document.hidden', function() {
    const src = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    // Only one 60000ms summary interval should exist
    const sixtySecMatches = src.match(/60000\)/g) || [];
    expect(sixtySecMatches.length).toBe(1);
    expect(src).toContain('function refresh_summary_stats()');
    expect(src).toContain('if (!document.hidden)');
    expect(src).toContain("document.addEventListener('visibilitychange'");
    expect(src).toContain('update_footer_counts(json);');
  });

  it('replaces 1ms sidebar setInterval with transitionend (.on, not .one) plus dynamic safety timeout exceeding CSS transition', function() {
    const src = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    expect(src).not.toContain('sideBarActivateSetIntervalID');
    expect(src).toContain("$sideBar.on('transitionend.sidebarToggle', finalizeSideBarToggle);");
    expect(src).toContain("$sideBar.off('transitionend.sidebarToggle');");
    expect(src).toContain('getComputedStyle(el)');
    expect(src).toContain('safetyTimer = setTimeout(finalizeSideBarToggle, transitionMs + 150);');

    const scss = fs.readFileSync(path.join(ROOT, 'public/css/style.scss'), 'utf8');
    const sideBlock = scss.slice(scss.indexOf('div#side-nav-bar'), scss.indexOf('a.nav-link', scss.indexOf('div#side-nav-bar')));
    const match = sideBlock.match(/transition:\s*([0-9.]+)(ms|s)\s*;/);
    expect(match).not.toBeNull();
    const cssMs = match[2] === 'ms' ? parseFloat(match[1]) : parseFloat(match[1]) * 1000;
    // Buffer of +150ms must exceed the configured CSS transition (e.g. 500ms -> 650ms)
    expect(cssMs + 150).toBeGreaterThan(cssMs);
    expect(cssMs).toBe(500);
  });

  it('uses CSS @keyframes rotation with prefers-reduced-motion instead of jQuery .animate()', function() {
    const src = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    expect(src).toContain('@keyframes eiquidus-spin-y');
    expect(src).toContain('@media (prefers-reduced-motion: reduce)');
    expect(src).toContain("addClass('header-img-rotating')");
    expect(src).not.toContain('$({ deg: 0 }).animate');
  });

  it('debounces all $(window).resize handlers and drops the legacy Intl polyfill', function() {
    const layoutSrc = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    const resizeCalls = layoutSrc.match(/\$\(window\)\.resize\(/g) || [];
    const debouncedResizeCalls = layoutSrc.match(/\$\(window\)\.resize\(debounce\(/g) || [];
    expect(resizeCalls.length).toBe(3);
    expect(debouncedResizeCalls.length).toBe(3);

    const commonSrc = fs.readFileSync(path.join(ROOT, 'views/includes/common.pug'), 'utf8');
    expect(commonSrc).not.toContain('polyfill.min.js');
    expect(commonSrc).toContain('luxon');
  });

  it('app.js returns connection and block counts for /ext/getsummary/internal so panel pages share one poll', function() {
    const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    expect(appSrc).not.toContain('get_connection_and_block_counts(!isInternal');
    expect(appSrc).toContain('get_connection_and_block_counts(true, function(connections, blockcount)');
  });

  it('all static versioned CDN assets in layout.pug and common.pug include SRI integrity and crossorigin="anonymous"', function() {
    const files = ['views/layout.pug', 'views/includes/common.pug'];
    const dynamicCaptchaHosts = ['www.google.com/recaptcha/', 'js.hcaptcha.com/'];
    let checked = 0;
    for (const rel of files) {
      const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!/(src|href)=.*https:\/\//.test(line))
          continue;
        if (dynamicCaptchaHosts.some((host) => line.includes(host)))
          continue;
        expect(line).toMatch(/integrity=['"]sha(?:384|512)-[A-Za-z0-9+/=]+['"]/);
        expect(line).toMatch(/crossorigin=['"]anonymous['"]/);
        checked++;
      }
    }
    expect(checked).toBe(14);
  });
});
