/* 時間帯の光（朝・昼・夕・夜）。<head> で先に読んで、最初の描画から正しい色にする。
   CSP でインラインの script が使えないので、別のファイルにしている。
   固定したいときは せってい から（localStorage の coven.theme）。 */
(function () {
  'use strict';

  var KEY = 'coven.theme';
  var THEMES = ['morning', 'day', 'evening', 'night'];
  var root = document.documentElement;
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function pref() {
    try {
      var v = window.localStorage.getItem(KEY);
      return THEMES.indexOf(v) >= 0 ? v : 'auto';
    } catch (e) {
      return 'auto';
    }
  }

  // 決め方: 端末がダークなら夜。あとは時刻で
  function themeAt(date) {
    if (mq && mq.matches) return 'night';
    var h = date.getHours();
    if (h >= 5 && h < 9) return 'morning';
    if (h >= 9 && h < 16) return 'day';
    if (h >= 16 && h < 19) return 'evening';
    return 'night';
  }

  function apply() {
    try {
      var p = pref();
      var t = p === 'auto' ? themeAt(new Date()) : p;
      if (root.getAttribute('data-theme') !== t) root.setAttribute('data-theme', t);
    } catch (e) {
      /* 失敗しても昼のままで読める */
    }
  }

  apply();

  window.covenTheme = {
    themes: THEMES,
    get: pref,
    set: function (v) {
      try {
        if (THEMES.indexOf(v) >= 0) window.localStorage.setItem(KEY, v);
        else window.localStorage.removeItem(KEY);
      } catch (e) {
        /* 覚えられなくても、いまの画面には効かせる */
      }
      // 手で選んだときは一瞬で切りかえる（ゆっくりの切替は、時刻で自動に変わるときだけ）
      root.classList.add('no-anim');
      apply();
      settle();
    },
    apply: apply,
  };

  setInterval(apply, 60000);
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) apply();
  });

  // 最初の描画では色の切替を見せない。描いてから、ゆっくりの切替（90秒）を戻す
  function settle() {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        root.classList.remove('no-anim');
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', settle);
  else settle();
})();
