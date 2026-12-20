// A spectrum display for Classic Amp. It is told only who is speaking (as a colour and a
// level), never who they are, and it cannot reach the network: it just draws.
var cv = weave.canvas;
var ctx = cv.getContext('2d');
var bars = new Array(24).fill(0);
var voices = [];
var accent = '#00e25a';

weave.on('colours', function (c) { if (c && c.accent) accent = c.accent; });
weave.on('voices', function (v) { voices = Array.isArray(v) ? v : []; });

function frame() {
    var w = cv.width = cv.clientWidth || 300;
    var h = cv.height = cv.clientHeight || 80;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    var loud = 0;
    for (var i = 0; i < voices.length; i++) loud = Math.max(loud, voices[i].level || 0);
    var bw = w / bars.length;
    for (var b = 0; b < bars.length; b++) {
        var target = loud * (0.35 + 0.65 * Math.abs(Math.sin(b * 1.7 + Date.now() / 180)));
        bars[b] = Math.max(target, bars[b] * 0.9);
        var bh = Math.max(2, bars[b] * h);
        ctx.fillStyle = accent;
        ctx.fillRect(b * bw + 1, h - bh, bw - 2, bh);
    }
    requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
