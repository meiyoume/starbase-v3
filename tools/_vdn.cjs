const https = require('https');
const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const url = 'https://vdnx.live.cntv.cn/api/v3/vdn/livets?channel=cctv1&vn=1&pdrm=1&uid=&iflv=1&video-player=1';
https.get(url, { headers: { 'User-Agent': ua, Referer: 'https://tv.cctv.com/' } }, (r) => {
  let b = '';
  r.on('data', (c) => { b += c; });
  r.on('end', () => {
    console.log('status', r.statusCode);
    console.log(b.slice(0, 1200));
  });
}).on('error', (e) => console.log('ERR', e.message));
