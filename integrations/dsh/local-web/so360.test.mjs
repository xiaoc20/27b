import { parseSo360 } from './so360.mjs';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};

const HTML = `<html><body><ul>
  <li class="res-list" data-result-type="normal">
    <h3 class="res-title"><a href="https://www.so.com/link?m=abc"
      data-mdurl="https://www.pconline.com.cn/product/notebook/">RTX5080笔记本价格_太平洋</a></h3>
    <p class="res-desc">2026年7月24日 - 报价、参数、评测。 www.pconline.com.cn反馈</p>
  </li>
  <li class="res-list" data-result-type="ad">
    <h3><a href="https://e.360.cn/" data-mdurl="https://e.360.cn/ad">广告：买显卡上XX</a></h3>
  </li>
  <li class="res-list ec_ad">
    <h3><a href="https://ad.example.com/" data-mdurl="https://ad.example.com/x">推广内容</a></h3>
  </li>
  <li class="res-list">
    <h3><a href="https://www.so.com/link?m=img" data-mdurl="https://image.so.com/i?q=rtx">RTX5080图片</a></h3>
  </li>
  <li class="res-list">
    <h3><a href="https://www.so.com/link?m=news" data-mdurl="https://news.so.com/ns?q=rtx">最新相关消息</a></h3>
  </li>
  <li class="res-list">
    <h3><a href="https://www.so.com/link?m=zol" data-mdurl="https://m.zol.com.cn/article/1.html">ZOL 报价</a></h3>
    <div class="res-comm-con">2026年7月21日 - 券后 16449 元。 m.zol.com.cn反馈</div>
  </li>
</ul></body></html>`;

const sources = parseSo360(HTML);
check('keeps two organic results', sources.length === 2, String(sources.length));
check('real url preferred', sources[0]?.url === 'https://www.pconline.com.cn/product/notebook/', JSON.stringify(sources[0]));
check('snippet cleaned', sources[0]?.snippet === '2026年7月24日 - 报价、参数、评测。', JSON.stringify(sources[0]?.snippet));
check('no ad result', !sources.some((s) => /e\.360|ad\.example/.test(s.url)), JSON.stringify(sources));
check('no aggregator', !sources.some((s) => /image\.so\.com|news\.so\.com/.test(s.url)));

check('empty page', parseSo360('<html></html>').length === 0);
check('garbage', parseSo360('not html').length === 0);

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
