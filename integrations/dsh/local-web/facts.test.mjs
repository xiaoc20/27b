import { detect, detectFx, parseSinaFx, parseSinaCrypto, parseSinaSpot, parseWttr, parseOpenMeteo } from './facts.mjs';

let failed = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? '  ' + detail : ''}`);
};

const fxCases = [
  ['现在美元兑人民币汇率多少？', 'USD', 'CNY', null],
  ['人民币兑美元汇率', 'CNY', 'USD', null],
  ['100 美元换多少人民币', 'USD', 'CNY', 100],
  ['日元汇率多少', 'JPY', 'CNY', null],
  ['1 万日元等于多少人民币', 'JPY', 'CNY', 10000],
  ['欧元兑日元现在多少', 'EUR', 'JPY', null],
  ['人民币汇率', 'USD', 'CNY', null],
];
for (const [text, base, quote, amount] of fxCases) {
  const got = detectFx(text);
  const ok = got?.base === base && got?.quote === quote && (amount === null ? got?.amount == null : got?.amount === amount);
  check(ok, `fx ${JSON.stringify(text)} -> ${base}/${quote}${amount ? ' amount=' + amount : ''}`, got ? `got ${got.base}/${got.quote} amount=${got.amount}` : 'got null');
}

const detectCases = [
  ['现在几点', 'time'],
  ['今天星期几', 'time'],
  ['今天上海天气怎么样？', 'weather'],
  ['北京明天会下雨吗', 'weather'],
  ['weather in Shanghai', 'weather'],
  ['比特币今天价格', 'crypto'],
  ['以太坊现在多少钱', 'crypto'],
  ['现在金价多少', 'spot'],
  ['布伦特原油价格', 'spot'],
  ['1990 年美元兑人民币汇率', null],
  ['去年上海天气', null],
  ['Python 怎么合并两个字典？', null],
  ['帮我写一个查询今天天气的 Python 脚本', null],
  ['解释一下 RAG 的原理', null],
];
for (const [text, kind] of detectCases) {
  const got = detect(text);
  check((got?.kind ?? null) === kind, `detect ${JSON.stringify(text)} -> ${kind}`, `got ${got?.kind ?? 'null'}${got?.city ? ' city=' + got.city : ''}`);
}

const fxLine = '22:06:01,6.6660000000,6.6661000000,6.6670000000,42.0000000000,6.6672000000,6.6701000000,6.6659000000,6.6660000000,在岸人民币,-0.0150,-0.0010,0.0042,此行情由新浪财经计算得出,0.0000,0.0000,,2026-10-28';
const fx = parseSinaFx(fxLine, 'USD', 'CNY');
check(fx?.last === 6.666 && fx?.prev === 6.667 && fx?.name === '在岸人民币' && fx?.date === '2026-10-28',
  'parse Sina FX', JSON.stringify(fx));
check(parseSinaFx('', 'USD', 'CNY') === null, 'parse Sina FX rejects empty');

const cryptoLine = '22:08:11,0.0000,0.0000,80909.7700,0,80909.7700,81823.0000,80397.1400,80771.6200,比特币美元指数(BTC/USD),6590.7000,2026-10-28,534259784.7970,20104812.0000,USD,,0';
const crypto = parseSinaCrypto(cryptoLine);
check(crypto?.last === 80771.62 && crypto?.high === 81823 && crypto?.low === 80397.14 && crypto?.date === '2026-10-28',
  'parse Sina crypto', JSON.stringify(crypto));

const spotLine = '4046.93,4060.130,4046.93,4047.28,4070.74,4028.01,22:08:00,4060.13,4061.17,0,0,0,2026-10-28,伦敦金（现货黄金）';
const spot = parseSinaSpot(spotLine);
check(spot?.last === 4046.93 && spot?.prev === 4060.13 && spot?.high === 4070.74 && spot?.name.includes('伦敦金'),
  'parse Sina spot', JSON.stringify(spot));

const wttrJson = {
  current_condition: [{ temp_C: '17', FeelsLikeC: '16', humidity: '60', weatherCode: '116', observation_time: '02:00 PM' }],
  weather: [
    { date: '2026-10-28', mintempC: '14', maxtempC: '21', hourly: [{ chanceofrain: '10' }, { chanceofrain: '40' }] },
    { date: '2026-10-29', mintempC: '15', maxtempC: '22', hourly: [{ chanceofrain: '20' }] },
  ],
};
const weather = parseWttr(wttrJson, '上海');
check(weather?.temp === 17 && weather?.today?.max === 21 && weather?.today?.rain === 40 && weather?.tomorrow?.min === 15,
  'parse wttr', JSON.stringify(weather));
check(parseWttr({}, '上海') === null, 'parse wttr rejects empty');

const openMeteoJson = {
  current: { temperature_2m: 18.4, apparent_temperature: 17.9, relative_humidity_2m: 55, weather_code: 3 },
  daily: {
    time: ['2026-10-28', '2026-10-29'],
    temperature_2m_min: [12, 13], temperature_2m_max: [20, 21], precipitation_probability_max: [5, 30],
  },
};
const openMeteo = parseOpenMeteo(openMeteoJson, '北京');
check(openMeteo?.temp === 18.4 && openMeteo?.today?.max === 20 && openMeteo?.tomorrow?.rain === 30 && openMeteo?.code === 3,
  'parse open-meteo', JSON.stringify(openMeteo));
check(parseOpenMeteo({ current: {} }, '北京') === null, 'parse open-meteo rejects empty');

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
