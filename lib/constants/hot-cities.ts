/**
 * 40 座全球核心大都市（国内 20 城 + 海外 20 城），按站群规模均衡混编为 10 个分包：
 * 供 Cloudflare Cron #2 (cf-hot-cities.ts) 与前端首页共享单一事实源（零服务端依赖，不污染客户端包体）。
 */
export const HOT_CITY_PACKS: readonly (readonly string[])[] = [
  ['gl-tokyo', 'cn-chengdu', 'gl-singapore', 'gl-madrid'],        // Pack 0 (:09 / :39)
  ['gl-seoul', 'cn-hangzhou', 'gl-bangkok', 'gl-rome'],           // Pack 1 (:10 / :40)
  ['cn-shenzhen', 'cn-wuhan', 'cn-zhengzhou', 'gl-losangeles'],   // Pack 2 (:11 / :41)
  ['gl-delhi', 'cn-nanjing', 'cn-suzhou', 'gl-sanfrancisco'],     // Pack 3 (:12 / :42)
  ['gl-london', 'cn-changsha', 'cn-tianjin', 'cn-xiamen'],        // Pack 4 (:13 / :43)
  ['cn-guangzhou', 'cn-xian', 'cn-qingdao', 'gl-chicago'],        // Pack 5 (:14 / :44)
  ['cn-shanghai', 'cn-dalian', 'gl-sydney', 'gl-toronto'],        // Pack 6 (:15 / :45)
  ['cn-chongqing', 'cn-kunming', 'gl-melbourne', 'cn-shenyang'],  // Pack 7 (:16 / :46)
  ['cn-beijing', 'gl-paris', 'gl-hong-kong', 'cn-harbin'],        // Pack 8 (:17 / :47)
  ['gl-berlin', 'gl-moscow', 'gl-newyork', 'gl-taipei'],          // Pack 9 (:18 / :48)
];

const HOT_CITY_ID_SET = new Set<string>(HOT_CITY_PACKS.flat());

export function isPrewarmedHotCity(cityId: string): boolean {
  return HOT_CITY_ID_SET.has(cityId);
}
