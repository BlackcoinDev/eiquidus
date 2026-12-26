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

  it('includes Lighthouse CLS, SEO, a11y, and Chart.js animation: false fixes', function() {
    const layoutSrc = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    expect(layoutSrc).toContain("meta(name='description', content=metaDescription)");
    expect(layoutSrc).toContain('main#main-container(class=mainContainerClasses)');
    expect(layoutSrc).not.toMatch(/span#search-header-span\([^)]*\balt=/);
    expect(layoutSrc).not.toMatch(/span#search-header-span\([^)]*\baria-label=/);
    expect(layoutSrc).toContain("button#search-header-button(type='button', aria-label='Search'");
    expect(layoutSrc).toContain("a#side-header-toggle.side-header-toggle(href='#', aria-label='Expand Menu', aria-expanded='false')");
    expect(layoutSrc).toContain("$('a#side-header-toggle').attr('aria-label', toggleLabel).attr('aria-expanded', String(showMenu));");
    expect(layoutSrc).not.toContain("attr('alt', (showMenu");
    expect(layoutSrc).toContain('width="128" height="128"');
    const infoSrc = fs.readFileSync(path.join(ROOT, 'views/info.pug'), 'utf8');
    expect(infoSrc).toContain("img(src=settings.shared_pages.logo, alt=settings.coin.name + ' Logo', width='128', height='128'");
    expect(layoutSrc).toContain("const isLcpLogo = ('#{active}' === 'home');");
    expect(layoutSrc).toContain("img.vertical-align-middle(src=social.image_path, alt=settings.coin.name + ' ' + social.tooltip_text, width='31', height='31'");
    expect(layoutSrc).toContain("a.nav-link(href='/', aria-label=settings.localization.menu_explorer)");
    expect(layoutSrc).toContain("a.nav-link(href='/richlist', aria-label=settings.localization.menu_richlist)");
    expect((layoutSrc.match(/animation: false/g) || []).length).toBeGreaterThanOrEqual(2);

    const chartViews = [
      { file: 'views/market.pug', expected: 1 },
      { file: 'views/richlist.pug', expected: 1 },
      { file: 'views/reward.pug', expected: 2 }
    ];
    for (const cv of chartViews) {
      const src = fs.readFileSync(path.join(ROOT, cv.file), 'utf8');
      expect((src.match(/animation: false/g) || []).length).toBe(cv.expected);
    }

    const headerViews = [
      'address.pug', 'block.pug', 'claim_address.pug', 'error.pug', 'index.pug',
      'info.pug', 'market.pug', 'masternodes.pug', 'movement.pug', 'network.pug',
      'orphans.pug', 'reward.pug', 'richlist.pug', 'tx.pug'
    ];
    for (const hv of headerViews) {
      const full = path.join(ROOT, 'views', hv);
      expect(() => pug.compileFile(full)).not.toThrow();
      const src = fs.readFileSync(full, 'utf8');
      expect(src).toContain("alt=settings.coin.name + ' Logo', width='48', height='48'");
    }
  });

  it('defers all 5 Chart.js scripts in order, wraps reward.pug charts in ready(), and reserves chart/panel heights', function() {
    const layoutSrc = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    const chartScripts = [
      'chart.js@4.4.7/dist/chart.umd.min.js',
      'chartjs-chart-financial@0.1.1/dist/chartjs-chart-financial.min.js',
      'chartjs-plugin-crosshair@v2.0.5/build/chartjs-plugin-crosshair.min.js',
      'chartjs-adapter-luxon@1.3.1',
      'chartjs-plugin-annotation@3.1.0/dist/chartjs-plugin-annotation.min.js'
    ];
    let lastPos = -1;
    const lines = layoutSrc.split(/\r?\n/);
    for (const marker of chartScripts) {
      const idx = lines.findIndex((l) => l.includes(marker));
      expect(idx).toBeGreaterThan(lastPos);
      expect(lines[idx]).toMatch(/,\s*defer\)/);
      expect(lines[idx]).not.toMatch(/\basync\b/);
      lastPos = idx;
    }

    expect(layoutSrc).toContain('.panels-row-reserved-logo { min-height: 128px; }');
    expect(layoutSrc).toContain('.panels-row-reserved-stat { min-height: 108px; }');
    expect(layoutSrc).not.toContain("$('#nethashChartParent').fadeIn()");
    expect(layoutSrc).not.toContain("$('#difficultyChartParent').fadeIn()");

    const rewardSrc = fs.readFileSync(path.join(ROOT, 'views/reward.pug'), 'utf8');
    expect((rewardSrc.match(/\$\(document\)\.ready\(function\(\)/g) || []).length).toBeGreaterThanOrEqual(3);
    expect(rewardSrc).toContain("new Chart(ctx, { type: 'doughnut'");
    expect(rewardSrc).toContain("new Chart(ctx, { type: 'line'");

    const nhSrc = fs.readFileSync(path.join(ROOT, 'views/includes/nethash_chart.pug'), 'utf8');
    const dfSrc = fs.readFileSync(path.join(ROOT, 'views/includes/difficulty_chart.pug'), 'utf8');
    expect(nhSrc).not.toContain('display:none');
    expect(dfSrc).not.toContain('display:none');
    expect(() => pug.compileFile(path.join(ROOT, 'views/includes/nethash_chart.pug'))).not.toThrow();
    expect(() => pug.compileFile(path.join(ROOT, 'views/includes/difficulty_chart.pug'))).not.toThrow();
  });

  it('sets scrollbar-gutter: stable in style.scss and configures Chart.js scales.x before instantiation', function() {
    const scss = fs.readFileSync(path.join(ROOT, 'public/css/style.scss'), 'utf8');
    expect(scss).toMatch(/html\s*\{\s*scrollbar-gutter:\s*stable;\s*\}/);

    const layoutSrc = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    expect((layoutSrc.match(/maxSavedRecords == 0 \? \{ x: timeData\.xScale \} : \{\}/g) || []).length).toBe(2);
    expect(layoutSrc).not.toContain('nethashChart.options.scales.x = timeData.xScale');
    expect(layoutSrc).not.toContain('difficultyChart.options.scales.x = timeData.xScale');
  });

  it('initializes search tooltip on #search-header-button instead of span#search-header-span and conditionally preloads logo_panel LCP', function() {
    const layoutSrc = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    // Neither top nor side header span#search-header-span may carry tooltip/title attributes
    expect(layoutSrc).not.toMatch(/span#search-header-span\(/);
    expect((layoutSrc.match(/^\s*span#search-header-span\s*$/gm) || []).length).toBe(2);
    expect(layoutSrc).toContain("$('#search-header-button').tooltip({ title: 'Search', placement: 'left' });");
    expect(layoutSrc).toContain("$('#search-header-button').tooltip('hide');");
    expect(layoutSrc).not.toContain("$('#search-header-span').tooltip(");

    // Conditional LCP preload only when home + show_panels + logo_panel + non-empty logo
    expect(layoutSrc).toContain("if active == 'home' && settings.index_page.show_panels == true && hasLogoPanel && typeof settings.shared_pages.logo === 'string' && settings.shared_pages.logo.trim() !== ''");
    expect(layoutSrc).toContain("link(rel='preload', as='image', href=settings.shared_pages.logo, fetchpriority='high')");
    // Verify the preload sits early in <head> (before blocking stylesheets and scripts)
    const preloadIdx = layoutSrc.indexOf("link(rel='preload', as='image'");
    expect(preloadIdx).toBeGreaterThan(-1);
    expect(preloadIdx).toBeLessThan(layoutSrc.indexOf("link(rel='stylesheet'"));
    expect(preloadIdx).toBeLessThan(layoutSrc.indexOf("script(type='text/javascript'"));
    expect(preloadIdx).toBeLessThan(layoutSrc.indexOf('\n  body('));
  });

  it('versions local CSS/JS with served-file ?h=<mtime>, sets immutable only for matching versioned static assets, and sends Cache-Control: no-cache on rendered HTML', function(done) {
    const layoutSrc = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
    expect(layoutSrc).toContain("script(type='text/javascript', src='/js/custom.js' + (customJsHash == null ? '' : '?h=' + customJsHash))");

    const routesSrc = fs.readFileSync(path.join(ROOT, 'routes/index.js'), 'utf8');
    expect(routesSrc).toContain("get_file_timestamp('./public/css/custom.min.css')");
    expect(routesSrc).toContain("get_file_timestamp('./public/css/style.min.css')");
    expect(routesSrc).not.toContain("get_file_timestamp('./public/css/custom.scss')");
    expect(routesSrc).not.toContain("get_file_timestamp('./public/css/style.scss')");

    const { PassThrough } = require('stream');
    const http = require('http');
    const app = require('../app');
    const expectedCustomJsHash = parseInt(fs.statSync(path.join(ROOT, 'public/js/custom.js')).mtimeMs / 1000, 10);

    function invokeApp(reqPath) {
      return new Promise((resolve, reject) => {
        const socket = new PassThrough();
        socket.remoteAddress = '198.51.100.1';
        socket.cork = () => {};
        socket.uncork = () => {};

        const req = new http.IncomingMessage(socket);
        req.method = 'GET';
        req.url = reqPath;
        req.headers = { host: 'example.com' };
        req._read = () => {};
        req.push(null);

        const res = new http.ServerResponse(req);
        const chunks = [];
        res.assignSocket(socket);
        res.write = function(chunk, encoding, cb) {
          if (chunk != null)
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
          if (typeof encoding === 'function') encoding();
          else if (typeof cb === 'function') cb();
          return true;
        };
        res.end = function(chunk, encoding, cb) {
          if (chunk != null && typeof chunk !== 'function')
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
          const body = Buffer.concat(chunks).toString('utf8');
          if (typeof chunk === 'function') chunk();
          else if (typeof encoding === 'function') encoding();
          else if (typeof cb === 'function') cb();
          resolve({ status: res.statusCode, headers: res.getHeaders(), body });
          return res;
        };
        app(req, res, (err) => (err ? reject(err) : resolve({ status: res.statusCode, headers: res.getHeaders(), body: '' })));
      });
    }

    const checks = [
      invokeApp(`/js/custom.js?h=${expectedCustomJsHash}`),
      invokeApp('/js/custom.js'),
      invokeApp('/js/custom.js?h=9999999999'),
      invokeApp('/__nonexistent_cache_check__')
    ];

    const styleMinPath = path.join(ROOT, 'public/css/style.min.css');
    const hasStyleMin = fs.existsSync(styleMinPath);
    if (hasStyleMin) {
      const expectedStyleHash = parseInt(fs.statSync(styleMinPath).mtimeMs / 1000, 10);
      checks.push(invokeApp(`/css/style.min.css?h=${expectedStyleHash}`));
    }

    Promise.all(checks).then(([versioned, unversioned, wrongHash, htmlResp, styleVersioned]) => {
      expect(versioned.status).toBe(200);
      expect(versioned.headers['cache-control']).toBe('public, max-age=31536000, immutable');

      expect(unversioned.status).toBe(200);
      expect(unversioned.headers['cache-control']).toBe('public, max-age=3600');

      expect(wrongHash.status).toBe(200);
      expect(wrongHash.headers['cache-control']).toBe('public, max-age=3600');

      expect(htmlResp.status).toBe(404);
      expect(htmlResp.headers['cache-control']).toBe('no-cache');
      expect(htmlResp.headers['x-powered-by']).toBeUndefined();
      expect(htmlResp.body).toContain(`/js/custom.js?h=${expectedCustomJsHash}`);

      if (hasStyleMin) {
        expect(styleVersioned.status).toBe(200);
        expect(styleVersioned.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      }
      done();
    }).catch(done.fail);
  });
});
