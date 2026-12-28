/**
 * 건축물대장 + 길찾기 프록시 (Cloudflare Workers)
 * - 기존 건축물대장: GET /?op=title|recap|floor|basis&...
 * - 추가 길찾기  : GET /route?origin=경도,위도&destination=경도,위도&priority=TIME
 */

const BASE = "https://apis.data.go.kr/1613000/BldRgstHubService/";
const KAKAO_ROUTE_URL = "https://apis-navi.kakaomobility.com/v1/directions";

const OPS = {
  title: "getBrTitleInfo",       // 표제부
  recap: "getBrRecapTitleInfo",  // 총괄표제부
  floor: "getBrFlrOulnInfo",     // 층별개요
  basis: "getBrBasisOulnInfo",   // 기본개요
};

const TTL_FOUND = 60 * 60 * 24 * 7; // 결과 있음: 7일 캐시
const TTL_EMPTY = 60 * 60 * 24;     // 결과 없음: 1일 캐시

export default {
  async fetch(request, env, ctx) {
    const allowed = (env.ALLOWED_ORIGIN || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const origin = request.headers.get("Origin") || "";

    const cors = {
      "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0] || "",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    };

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET" && request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, cors);

    // ---- 관리자 화면 (비밀번호 필요, Origin 검사 전에 처리) ----
    const path0 = new URL(request.url).pathname;
    if (path0 === "/admin" && request.method === "GET") {
      return new Response(ADMIN_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if ((path0 === "/admin/list" || path0 === "/admin/del") && request.method === "POST") {
      let b = {};
      try { b = await request.json(); } catch (e) {}
      if (!env.ADMIN_KEY || typeof b.key !== "string" || b.key !== env.ADMIN_KEY) return json({ ok: false, error: "unauthorized" }, 401, {});
      if (!env.REPORTS) return json({ ok: false, error: "kv_not_bound" }, 500, {});
      if (path0 === "/admin/del") {
        if (typeof b.id === "string" && b.id.startsWith("r:")) await env.REPORTS.delete(b.id);
        return json({ ok: true }, 200, {});
      }
      const list = await env.REPORTS.list({ prefix: "r:", limit: 1000 });
      const items = list.keys.map((k) => ({ id: k.name, ...(k.metadata || {}) }));
      return json({ ok: true, items }, 200, {});
    }

    // 앱(허용 목록의 주소)에서 온 요청만 받음. Origin이 없는 호출(주소창·프로그램으로 직접 부르기)도 거부해서 남이 키 사용량을 쓰지 못하게 함
    if (!origin || !allowed.includes(origin)) return json({ ok: false, error: "origin_not_allowed" }, 403, cors);

    const url = new URL(request.url);
    const q = url.searchParams;

    // ---- 소방항공 운영현황: GET /heli-status (?refresh=1 은 즉시 갱신) ----
    if (url.pathname === "/heli-status") {
      try {
        let st = env.REPORTS ? await env.REPORTS.get("heli:status", "json") : null;
        const admin = !!env.ADMIN_KEY && request.headers.get("X-Admin-Key") === env.ADMIN_KEY;   // 강제 새로고침(?refresh=1)은 관리자 비밀번호가 있을 때만
        if (!st || (q.get("refresh") && admin)) st = await refreshHeli(env);
        const er = env.REPORTS ? await env.REPORTS.get("heli:err", "json") : null;   // 마지막 실패 기록 (성공하면 지움)
        // 오늘 자료가 아니면(새벽 4시 이후) 뒤에서 새로 받음. 30분에 한 번만 시도하고, 지금 요청에는 가진 자료를 바로 줌
        const kst = new Date(Date.now() + 9 * 3600 * 1000), today = kst.toISOString().slice(0, 10).replace(/-/g, "");
        const last = Math.max(Number(st.checked || 0), er ? Number(er.at || 0) : 0);
        if (st.date < today && kst.getUTCHours() >= 4 && Date.now() - last > 30 * 60 * 1000) ctx.waitUntil(refreshHeliSafe(env, 1));
        const lg = q.get("log") && env.REPORTS ? await env.REPORTS.get("heli:log", "json") : null;   // ?log=1 이면 최근 받기 기록도 줌
        return json({ ok: true, ...st, ...(er ? { err: er } : {}), ...(q.get("log") ? { log: lg || [] } : {}) }, 200, cors);
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 502, cors);
      }
    }

    // ---- 국가유산 근처 조회: GET /heritage?lat=&lng=&r=500&sido=34 (국가유산청 목록 API를 시도·종목별로 받아 7일 캐시) ----
    if (url.pathname === "/heritage") {
      try {
        const lat = Number(q.get("lat")), lng = Number(q.get("lng"));
        const r = Math.min(3000, Math.max(50, Number(q.get("r")) || 500));
        if (!isFinite(lat) || !isFinite(lng)) return json({ ok: false, error: "bad_params" }, 400, cors);
        const sidos = (q.get("sido") || "34").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 4);
        const kinds = ["11", "12", "13", "18", "21", "24", "25", "31", "79"];
        const tag = (b, t) => { const m = b.match(new RegExp("<" + t + ">\\s*(?:<!\\[CDATA\\[)?\\s*([\\s\\S]*?)\\s*(?:\\]\\]>)?\\s*</" + t + ">")); return m ? m[1].trim() : ""; };
        const cache = caches.default;
        let calls = 0;
        const loadSet = async (k, sd) => {
          const ck = new Request("https://heritage.cache/" + k + "/" + sd);
          const hit = await cache.match(ck);
          if (hit) return await hit.json();
          const out = [];
          for (let page = 1; page <= 6; page++) {
            if (++calls > 40) throw new Error("too_many_calls");
            const u = "https://www.khs.go.kr/cha/SearchKindOpenapiList.do?ccbaKdcd=" + k + "&ccbaCtcd=" + sd + "&pageUnit=500&pageIndex=" + page;
            const rs = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", "Accept": "application/xml,text/xml,*/*;q=0.8" } });
            if (!rs.ok) throw new Error("khs_" + rs.status);
            const x = await rs.text();
            const items = x.split("<item>").slice(1);
            items.forEach((b) => {
              if (tag(b, "ccbaCncl") === "Y") return;
              const la = Number(tag(b, "latitude")), lo = Number(tag(b, "longitude"));
              if (!la || !lo) return;
              out.push({ n: tag(b, "ccbaMnm1"), k: tag(b, "ccmaName"), si: tag(b, "ccsiName"), y: la, x: lo });
            });
            const total = Number(tag(x, "totalCnt")) || 0;
            if (page * 500 >= total || !items.length) break;
          }
          await cache.put(ck, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=604800" } }));
          return out;
        };
        const all = [];
        for (const sd of sidos) for (const k of kinds) (await loadSet(k, sd)).forEach((o) => all.push(o));
        const cs = Math.cos(lat * Math.PI / 180);
        const near = all
          .map((o) => ({ ...o, d: Math.round(Math.hypot((o.x - lng) * 111320 * cs, (o.y - lat) * 110540)) }))
          .filter((o) => o.d <= r)
          .sort((a, b) => a.d - b.d)
          .slice(0, 20);
        return json({ ok: true, total: all.length, items: near }, 200, cors);
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 502, cors);
      }
    }

    // ---- 국가유산 상세 한 건: GET /heritage-detail?kd=종목코드&as=지정번호&ct=시도코드 (30일 캐시) ----
    if (url.pathname === "/heritage-detail") {
      try {
        const kd = q.get("kd") || "", as = q.get("as") || "", ct = q.get("ct") || "";
        if (!/^\d{1,3}$/.test(kd) || !/^\d{6,16}$/.test(as) || !/^[0-9A-Z]{1,3}$/.test(ct)) return json({ ok: false, error: "bad_params" }, 400, cors);
        const cache = caches.default;
        const ck = new Request("https://heritage.cache/dt/" + kd + "/" + as + "/" + ct);
        const hit = await cache.match(ck);
        if (hit) return json(await hit.json(), 200, cors);
        const rs = await fetch("https://www.khs.go.kr/cha/SearchKindOpenapiDt.do?ccbaKdcd=" + kd + "&ccbaAsno=" + as + "&ccbaCtcd=" + ct, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", "Accept": "application/xml,text/xml,*/*;q=0.8" } });
        if (!rs.ok) return json({ ok: false, error: "khs_" + rs.status }, 502, cors);
        const x = await rs.text();
        const tag = (t) => { const m = x.match(new RegExp("<" + t + ">\\s*(?:<!\\[CDATA\\[)?\\s*([\\s\\S]*?)\\s*(?:\\]\\]>)?\\s*</" + t + ">")); return m ? m[1].trim() : ""; };
        const out = { ok: true, name: tag("ccbaMnm1"), kind: tag("ccmaName"), cls: [tag("gcodeName"), tag("bcodeName"), tag("mcodeName"), tag("scodeName")].filter(Boolean), quan: tag("ccbaQuan"), asdt: tag("ccbaAsdt"), era: tag("ccceName"), poss: tag("ccbaPoss"), admin: tag("ccbaAdmin"), lcad: tag("ccbaLcad") };
        if (out.name) await cache.put(ck, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=2592000" } }));
        return json(out, 200, cors);
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 502, cors);
      }
    }

    // ---- 브리핑용 대상물 일치: GET /bigdata-match?sgg=시군구&emd=읍면동&nm=이름1|이름2 (소방빅데이터, 12시간 캐시) ----
    if (url.pathname === "/bigdata-match") {
      try {
        const sgg = (q.get("sgg") || "").trim(), emd = (q.get("emd") || "").trim();
        const names = (q.get("nm") || "").split("|").map((s) => s.trim()).filter((s) => s.length >= 3 && s.length <= 40).slice(0, 4);
        if (!sgg || !emd || sgg.length > 20 || emd.length > 20 || !names.length) return json({ ok: false, error: "bad_params" }, 400, cors);
        if (!env.BIGDATA_KEY) return json({ ok: false, error: "key_missing" }, 500, cors);
        const norm = (s) => String(s || "").replace(/[\s()\[\]·・.,\-_]/g, "");
        const want = names.map(norm);
        const call = async (api, f) => {
          let rs = await fetch(api, { method: "POST", headers: { "X-API-KEY": env.BIGDATA_KEY, "Content-Type": "application/json" }, body: JSON.stringify(f) });
          if (rs.status === 400 || rs.status === 415) {
            const fs = {}; Object.keys(f).forEach((k) => (fs[k] = String(f[k])));
            rs = await fetch(api, { method: "POST", headers: { "X-API-KEY": env.BIGDATA_KEY, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fs).toString() });
          }
          if (!rs.ok) return null;
          let d = null; try { d = JSON.parse(await rs.text()); } catch (e) {}
          if (!d) return null;
          const rows = Array.isArray(d) ? d : (d.data || d.content || d.items || d.list || d.result || []);
          return Array.isArray(rows) ? rows : [];
        };
        const cache = caches.default;
        const ck = new Request("https://bigdata.cache/v2/" + encodeURIComponent(sgg + "/" + emd));
        let all = null;
        const hit = await cache.match(ck);
        if (hit) all = await hit.json();
        if (!all) {
          let ft = (await call("http://www.bigdata-119.kr/fsdpApi/rest/v1/fire-targets", { page: 1, size: 2000, sggNm: sgg, emdNm: emd })) || [];
          if (!ft.length) ft = (await call("http://www.bigdata-119.kr/fsdpApi/rest/v1/fire-targets", { page: 1, size: 2000, emdNm: emd })) || []; // 세종처럼 시군구가 빈 지역
          const fire = ft.map((r) => ({ b: r.bldgNm || r.trgtobjNm || "", u: r.trgtobjNm || "", a: r.useAprvYmd || "", g: r.lgzFireWktrgtYn || "" })).filter((r) => r.b);
          let mu = [];
          for (let pg = 1; pg <= 15; pg++) {
            const rows = await call("http://www.bigdata-119.kr/fsdpApi/rest/v1/multiuse-facilities", { page: pg, size: 100, conmAddr: sgg + " " + emd });
            if (!rows || !rows.length) { if (pg === 1) { const r2 = await call("http://www.bigdata-119.kr/fsdpApi/rest/v1/multiuse-facilities", { page: 1, size: 100, conmAddr: emd }); if (r2) mu = mu.concat(r2); } break; }
            mu = mu.concat(rows);
            if (rows.length < 100) break;
          }
          const multi = mu.map((r) => ({ b: r.bldgNm || "", n: r.conmNm || "", t: r.tpbizNm || "", f: r.flrNoNm || "", on: r.useYn || "" })).filter((r) => r.b);
          all = { fire, multi, nf: ft.length, nm: mu.length };
          await cache.put(ck, new Response(JSON.stringify(all), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=43200" } }));
        }
        const fire = all.fire.filter((r) => want.includes(norm(r.b)) || (r.u && want.includes(norm(r.u)))).slice(0, 3);
        const mAll = all.multi.filter((r) => want.includes(norm(r.b)));
        return json({ ok: true, fire, multi: mAll.slice(0, 5), multiTotal: mAll.length, scanned: { fire: all.nf, multi: all.nm } }, 200, cors);
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 502, cors);
      }
    }

    // ---- 다중이용업소 시험: GET /multiuse?addr=주소일부 (소방빅데이터 multiuse-facilities, 키는 BIGDATA_KEY) ----
    if (url.pathname === "/multiuse") {
      try {
        const addr = (q.get("addr") || "").trim();
        if (addr.length < 4 || addr.length > 80) return json({ ok: false, error: "addr_too_short" }, 400, cors);
        if (!env.BIGDATA_KEY) return json({ ok: false, error: "key_missing" }, 500, cors);
        const api = "http://www.bigdata-119.kr/fsdpApi/rest/v1/multiuse-facilities";
        const body = { page: 1, size: 100, conmAddr: addr };
        let rs = await fetch(api, { method: "POST", headers: { "X-API-KEY": env.BIGDATA_KEY, "Content-Type": "application/json" }, body: JSON.stringify(body) });
        let how = "json";
        if (rs.status === 400 || rs.status === 415) {
          rs = await fetch(api, { method: "POST", headers: { "X-API-KEY": env.BIGDATA_KEY, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ page: "1", size: "100", conmAddr: addr }).toString() });
          how = "form";
        }
        const txt = await rs.text();
        let data = null;
        try { data = JSON.parse(txt); } catch (e) {}
        if (!rs.ok || !data) return json({ ok: false, error: "upstream_" + rs.status, how, raw: txt.slice(0, 300) }, 502, cors);
        const rows = Array.isArray(data) ? data : (data.data || data.content || data.items || data.list || data.result || []);
        const list = (Array.isArray(rows) ? rows : []).map((r) => ({
          nm: r.conmNm || "", biz: r.tpbizNm || "", flr: r.flrNoNm || "", addr: r.conmAddr || "", road: r.roadNm || "",
          bldg: r.bldgNm || "", use: r.bdstUsgNm || "", obj: r.trgtobjNm || "", on: r.useYn || "",
        }));
        return json({ ok: true, how, count: list.length, keys: Array.isArray(rows) && rows[0] ? Object.keys(rows[0]).length : 0, items: list.slice(0, 50) }, 200, cors);
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 502, cors);
      }
    }

    // ---- 특정소방대상물 시험: GET /firetargets?sgg=시군구&emd=읍면동 (소방빅데이터 fire-targets, 키는 BIGDATA_KEY) ----
    if (url.pathname === "/firetargets") {
      try {
        const sgg = (q.get("sgg") || "").trim(), emd = (q.get("emd") || "").trim();
        if (!sgg || sgg.length > 20 || emd.length > 20) return json({ ok: false, error: "bad_params" }, 400, cors);
        if (!env.BIGDATA_KEY) return json({ ok: false, error: "key_missing" }, 500, cors);
        const api = "http://www.bigdata-119.kr/fsdpApi/rest/v1/fire-targets";
        const f = { page: "1", size: "2000", sggNm: sgg };
        if (emd) f.emdNm = emd;
        let rs = await fetch(api, { method: "POST", headers: { "X-API-KEY": env.BIGDATA_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ ...f, page: 1, size: 2000 }) });
        let how = "json";
        if (rs.status === 400 || rs.status === 415) {
          rs = await fetch(api, { method: "POST", headers: { "X-API-KEY": env.BIGDATA_KEY, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(f).toString() });
          how = "form";
        }
        const txt = await rs.text();
        let data = null;
        try { data = JSON.parse(txt); } catch (e) {}
        if (!rs.ok || !data) return json({ ok: false, error: "upstream_" + rs.status, how, raw: txt.slice(0, 300) }, 502, cors);
        const rows = Array.isArray(data) ? data : (data.data || data.content || data.items || data.list || data.result || []);
        const arr = Array.isArray(rows) ? rows : [];
        const withNo = arr.filter((r) => /\d/.test(r.addr || "")).length;
        const list = arr.map((r) => ({
          obj: r.trgtobjNm || "", bldg: r.bldgNm || "", addr: r.addr || "", emd: r.emdNm || "",
          pub: r.pbnstYn || "", cul: r.cltptyYn || "", arson: r.arsonMngTrgtYn || "", chk: r.isfChckTrgtTypeNm || "", big: r.lgzFireWktrgtYn || "", apv: r.useAprvYmd || "",
        }));
        return json({ ok: true, how, count: list.length, addrWithDigits: withNo, items: list.slice(0, 80) }, 200, cors);
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 502, cors);
      }
    }

    // ---- 기상청 초단기실황 + 초단기예보: GET /weather?lat=&lng= ----
    // ---- 일출/일몰/시민박명: GET /sun?lat=&lng= (한국천문연구원 출몰시각, 키는 비밀값 SUN_KEY) ----
    if (url.pathname === "/sun") {
      if (!env.SUN_KEY) return json({ ok: false, error: "sun_key_missing" }, 500, cors);
      const lat = parseFloat(q.get("lat")), lng = parseFloat(q.get("lng"));
      if (!isFinite(lat) || !isFinite(lng)) return json({ ok: false, error: "bad_params" }, 400, cors);
      try {
        const k = new Date(Date.now() + 9 * 3600000);
        const p2 = (n) => String(n).padStart(2, "0");
        const locdate = k.getUTCFullYear() + p2(k.getUTCMonth() + 1) + p2(k.getUTCDate());
        const api = "https://apis.data.go.kr/B090041/openapi/service/RiseSetInfoService/getLCRiseSetInfo?" + new URLSearchParams({
          ServiceKey: env.SUN_KEY, locdate, longitude: lng.toFixed(4), latitude: lat.toFixed(4), dnYn: "Y",
        }).toString();
        const rs = await fetch(api);
        const tx = await rs.text();
        const g = (tag) => { const m = tx.match(new RegExp("<" + tag + ">\\s*(\\d{4})\\s*</" + tag + ">")); return m ? m[1] : ""; };
        const out = { sunrise: g("sunrise"), sunset: g("sunset"), civilm: g("civilm"), civile: g("civile") };
        if (!out.sunrise || !out.sunset) return json({ ok: false, error: "sun_parse_failed", head: tx.slice(0, 200) }, 502, cors);
        return json({ ok: true, date: locdate, ...out }, 200, cors);
      } catch (e) {
        return json({ ok: false, error: "sun_failed" }, 502, cors);
      }
    }

    if (url.pathname === "/weather") {
      if (!env.KMA_KEY) return json({ ok: false, error: "kma_not_configured" }, 500, cors);
      const lat = parseFloat(q.get("lat")), lng = parseFloat(q.get("lng"));
      if (!isFinite(lat) || !isFinite(lng)) return json({ ok: false, error: "bad_params" }, 400, cors);
      const g = kmaGrid(lat, lng);
      const p2 = (n) => String(n).padStart(2, "0");
      const ds = (t) => t.getUTCFullYear() + p2(t.getUTCMonth() + 1) + p2(t.getUTCDate());
      const now = Date.now() + 9 * 3600000;
      const t1 = new Date(now - 15 * 60000);
      let t2 = new Date(now - 45 * 60000);
      if (t2.getUTCMinutes() < 30) t2 = new Date(t2.getTime() - 3600000);
      const mk = (name, bd, bt) => {
        const u = new URL("https://apihub.kma.go.kr/api/typ02/openApi/VilageFcstInfoService_2.0/" + name);
        u.search = new URLSearchParams({
          pageNo: "1", numOfRows: "100", dataType: "JSON", base_date: bd, base_time: bt,
          nx: String(g.nx), ny: String(g.ny), authKey: env.KMA_KEY,
        }).toString();
        return u.toString();
      };
      const get = async (u) => {
        try {
          const r = await fetch(u, { cf: { cacheTtl: 300 } });
          const d = await r.json();
          return (d && d.response && d.response.body && d.response.body.items && d.response.body.items.item) || null;
        } catch (e) { return null; }
      };
      const [ncst, fcst] = await Promise.all([
        get(mk("getUltraSrtNcst", ds(t1), p2(t1.getUTCHours()) + "00")),
        get(mk("getUltraSrtFcst", ds(t2), p2(t2.getUTCHours()) + "30")),
      ]);
      if (!ncst) return json({ ok: false, error: "no_data" }, 502, cors);
      const o = {};
      ncst.forEach((it) => { o[it.category] = it.obsrValue; });
      const by = {};
      (fcst || []).forEach((it) => {
        const k = it.fcstDate + it.fcstTime;
        (by[k] = by[k] || { t: it.fcstTime })[it.category] = it.fcstValue;
      });
      const keys = Object.keys(by).sort();
      const fc = [0, 2].filter((i) => keys[i]).map((i) => {
        const x = by[keys[i]];
        return { t: x.t, temp: x.T1H, wind: x.WSD, dir: x.VEC, rain: x.RN1, pty: x.PTY };
      });
      return json({ ok: true, temp: o.T1H, wind: o.WSD, dir: o.VEC, rain: o.RN1, hum: o.REH, pty: o.PTY, fc }, 200, cors);
    }

    // ---- 산불위험지수(시군구): GET /forest?code=시군구코드5자리 (산림청 산불위험예보 forestPointV2, 키는 SERVICE_KEY) ----
    if (url.pathname === "/forest") {
      if (!env.SERVICE_KEY) return json({ ok: false, error: "server_not_configured" }, 500, cors);
      const code = String(q.get("code") || "");
      if (!/^\d{5}$/.test(code)) return json({ ok: false, error: "bad_params" }, 400, cors);
      try {
        const u = new URL("https://apis.data.go.kr/1400377/forestPointV2/forestPointListSigunguSearchV2");
        u.search = new URLSearchParams({
          serviceKey: env.SERVICE_KEY, pageNo: "1", numOfRows: "1", _type: "xml",
          localAreas: code, upplocalcd: code.slice(0, 2), excludeForecast: "1",
        }).toString();
        const r = await fetch(u.toString(), { cf: { cacheTtl: 1800 } });
        const x = await r.text();
        const m = x.match(/<item>([\s\S]*?)<\/item>/);
        if (!m) return json({ ok: false, error: "no_data" }, 404, cors);
        const g = (t) => { const k = m[1].match(new RegExp("<" + t + ">([^<]*)</" + t + ">")); return k ? k[1].trim() : ""; };
        const n = (t) => Number(String(g(t)).replace(/,/g, ""));
        const d = [n("d1"), n("d2"), n("d3"), n("d4")];
        if (d.some((v) => !isFinite(v))) return json({ ok: false, error: "no_data" }, 404, cors);
        return json({ ok: true, name: g("sigun"), at: g("analdate"), d, mean: n("meanavg"), max: n("maxi") }, 200, cors);
      } catch (e) {
        return json({ ok: false, error: "upstream" }, 502, cors);
      }
    }

    // ---- 도로 CCTV: GET /cctv?lat=&lng= (국가교통정보센터 cctvInfo, 키는 ITS_KEY) 10km 안에서 가까운 순 3개 ----
    if (url.pathname === "/cctv") {
      if (!env.ITS_KEY) return json({ ok: false, error: "key_missing" }, 500, cors);
      const lat = parseFloat(q.get("lat")), lng = parseFloat(q.get("lng"));
      if (!isFinite(lat) || !isFinite(lng)) return json({ ok: false, error: "bad_params" }, 400, cors);
      const sLat = Math.round(lat / 0.02) * 0.02, sLng = Math.round(lng / 0.02) * 0.02;   // 근처 검색은 같은 요청이 되도록 격자에 맞춤(저장 적중률)
      const dLat = 12.5 / 111, dLng = 12.5 / (111 * Math.cos(lat * Math.PI / 180));
      const hav = (a, b, c, d) => {
        const R = 6371000, r = Math.PI / 180;
        const x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
        return 2 * R * Math.asin(Math.sqrt(x));
      };
      const dbg = {};
      let refused = "";   // 열쇠 거절, 호출 한도 초과처럼 국가교통정보센터가 거절한 까닭
      const getC = async (type) => {
        try {
          const u = new URL("https://openapi.its.go.kr:9443/cctvInfo");
          u.search = new URLSearchParams({
            apiKey: env.ITS_KEY, type, cctvType: "4",
            minX: (sLng - dLng).toFixed(4), maxX: (sLng + dLng).toFixed(4), minY: (sLat - dLat).toFixed(4), maxY: (sLat + dLat).toFixed(4),
            getType: "json",
          }).toString();
          let r, tx;
          // 보통 1초 안에 답하지만 가끔 멈춤. 4초에 끊고 다시 묻되, 멈춘 요청의 저장 자리를 같이 기다리지 않게 다시 물을 때는 저장을 쓰지 않음
          for (let k = 0; k < 4; k++) {
            const ac = new AbortController();
            const tm = setTimeout(() => ac.abort(), 4000);
            try {
              r = await fetch(u.toString(), k ? { signal: ac.signal } : { cf: { cacheTtl: 300, cacheEverything: true }, signal: ac.signal });
              tx = await r.text();
              if (tx.charAt(0) === "{") break;   // 거절 답도 JSON이라 다시 묻지 않음(호출 횟수 아낌)
            } catch (e) { if (k === 3) throw e; } finally { clearTimeout(tm); }
          }
          dbg[type] = { s: r.status, h: tx.slice(0, 160).replace(/apiKey=[^&\s"]*/g, "apiKey=***") };
          const d = JSON.parse(tx);
          if (!d || !d.response) {
            const h = (d && d.header) || {};
            refused = ((h.resultCode || r.status) + " " + (h.resultMsg || "")).trim().slice(0, 160);
            return null;
          }
          const a = d.response.data;
          return Array.isArray(a) ? a : (a ? [a] : []);
        } catch (e) { dbg[type] = Object.assign(dbg[type] || {}, { e: String(e && e.message || e).slice(0, 120) }); return null; }
      };
      const [ex, its] = await Promise.all([getC("ex"), getC("its")]);
      // 거절은 다시 물어도 같으므로 앱이 되풀이하지 않게 4xx로 알림
      if (refused && !(ex && ex.length) && !(its && its.length)) return json({ ok: false, error: "its_refused", msg: refused }, 424, cors);
      if (ex === null && its === null) return json({ ok: false, error: "upstream" }, 502, cors);
      const seen = new Set(); const out = [];
      [...(ex || []), ...(its || [])].forEach((c) => {
        const x = parseFloat(c.coordx), y = parseFloat(c.coordy), cu = String(c.cctvurl || "");
        if (!isFinite(x) || !isFinite(y) || !/^https:\/\//.test(cu) || seen.has(cu)) return;
        seen.add(cu);
        const dd = hav(lat, lng, y, x);
        if (dd > 10000) return;
        out.push({ n: String(c.cctvname || "").replace(/;+\s*$/, "").trim(), u: cu, d: Math.round(dd), x: x, y: y });
      });
      out.sort((a, b) => a.d - b.d);
      return json({ ok: true, items: out.slice(0, 3) }, 200, cors);
    }

    // ---- 신고 받기: POST /report (도로 이름 / 종류 / 대략 위치만 저장, 시간·사용자 정보는 저장하지 않음) ----
    if (url.pathname === "/report") {
      if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, cors);
      if (!env.REPORTS) return json({ ok: false, error: "kv_not_bound" }, 500, cors);
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, error: "bad_json" }, 400, cors); }
      const KINDS = ["narrow", "wide", "dead", "nowarn"];
      const lat = Number(b && b.lat), lng = Number(b && b.lng);
      if (!KINDS.includes(b && b.kind) || !(lat > 32 && lat < 40) || !(lng > 123 && lng < 133)) {
        return json({ ok: false, error: "invalid_report" }, 400, cors);
      }
      const rn = String((b && b.rn) || "").replace(/[<>"'`]/g, "").slice(0, 40) || "이름 없음";

      // 같은 사용자가 한 시간에 10건까지만 (접속 주소는 해시로만 잠깐 보관)
      const ip = request.headers.get("CF-Connecting-IP") || "x";
      const hb = Math.floor(Date.now() / 3600000);
      const dig = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + "|" + hb));
      const rk = "l:" + [...new Uint8Array(dig)].slice(0, 8).map((x) => x.toString(16).padStart(2, "0")).join("");
      const used = Number((await env.REPORTS.get(rk)) || 0);
      if (used >= 10) return json({ ok: false, error: "too_many" }, 429, cors);
      await env.REPORTS.put(rk, String(used + 1), { expirationTtl: 3700 });

      // 약 100m 칸으로 묶어서 같은 도로·종류는 횟수만 올림
      const id = `r:${b.kind}:${rn}:${Math.round(lat * 1000)}_${Math.round(lng * 1000)}`;
      const cur = await env.REPORTS.getWithMetadata(id);
      const count = Number((cur.metadata && cur.metadata.count) || 0) + 1;
      await env.REPORTS.put(id, "1", { metadata: { rn, kind: b.kind, lat: +lat.toFixed(4), lng: +lng.toFixed(4), count } });
      return json({ ok: true }, 200, cors);
    }
    // ---- 우회 추천 AI: POST /detour-ai (검증된 후보 중 고르고 한 줄 이유) ----
    if (url.pathname === "/detour-ai" && request.method === "POST") {
      if (!origin || !allowed.includes(origin)) return json({ ok: false, error: "origin_not_allowed" }, 403, cors);
      if (!env.ANTHROPIC_API_KEY) return json({ ok: false, error: "ai_key_missing" }, 500, cors);
      const raw = await request.text();
      if (!raw || raw.length > 6000) return json({ ok: false, error: "bad_size" }, 413, cors);
      const SYS = "당신은 소방차 출동 경로 도우미입니다. 입력은 JSON입니다. orig는 원래 경로(min=소요 분, grade=위험도 등급 낮음/보통/높음, score=위험 점수로 작을수록 안전, hz=주의 구간 목록 n=도로명 w=폭m t=종류), cands는 코드가 이미 검증한 우회 후보(i=번호, extraMin=추가 분, extraKm=추가 km, grade=위험도 등급, score=위험 점수, left=남는 구간, via=경유 도로, tail=목적지 앞 500m 중 도로 자료가 없는 비율 noData(%)와 농로로 보이는 비율 farm(%)와 도로명이 없는 길이 unnamedM(m))입니다. 규칙: 1) cands 안에서만 고릅니다. 2) 위험 점수가 확실히 낮고 추가 시간이 작은 후보를 고릅니다. 3) 차이가 작거나 확신이 서지 않으면 pick을 null로 합니다. tail의 noData나 farm이 크면(약 30% 이상) 도로 자료 밖의 좁은 길일 수 있으므로 pick을 null로 합니다. 4) reason은 30자 이내 한국어 한 줄이고, 입력에 있는 도로명과 숫자만 쓰며, 구분은 '/'를 쓰고, '가정'이라는 말과 단정하는 표현은 쓰지 않습니다(예: 3.0m 좁은 길 2곳 피함). 5) 설명 없이 JSON만 출력합니다: {\"pick\":번호 또는 null,\"reason\":\"...\"}";
      let r;
      try {
        r = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: env.AI_MODEL || "claude-haiku-5-5", max_tokens: 200, system: SYS, messages: [{ role: "user", content: raw }] }),
        });
      } catch (e) {
        return json({ ok: false, error: "ai_unreachable" }, 502, cors);
      }
      if (!r.ok) return json({ ok: false, error: "ai_http_" + r.status }, 502, cors);
      const jj = await r.json();
      const txt = (jj.content || []).map((c) => c.text || "").join("");
      const mm = txt.match(/\{[\s\S]*\}/);
      let out = null;
      try { out = JSON.parse(mm[0]); } catch (e) {}
      if (!out) return json({ ok: false, error: "ai_parse" }, 502, cors);
      return json({ ok: true, pick: Number.isInteger(out.pick) ? out.pick : null, reason: typeof out.reason === "string" ? out.reason.slice(0, 40) : "" }, 200, cors);
    }

    // ---- 위성 폭 판독(시험용): POST /sat-width {img(base64 jpeg), mpp, name, dataW} ----
    if (url.pathname === "/sat-width" && request.method === "POST") {
      if (!origin || !allowed.includes(origin)) return json({ ok: false, error: "origin_not_allowed" }, 403, cors);
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, error: "bad_json" }, 400, cors); }
      const nm = String((b && b.name) || "").replace(/[<>"'`]/g, "").slice(0, 30);
      const dw = Number(b && b.dataW);
      // 자료 폭과 맞춰 보기: same(0.5m 안 일치) / narrower(사진이 더 좁음) / wider(사진이 더 넓음) / no_read(사진 판독 불가) / no_data(자료 없음)
      const finish = (o) => {
        const out = Object.assign({}, o);
        if (!(dw > 0)) out.check = "no_data";
        else if (out.width_m == null) out.check = "no_read";
        else out.check = Math.abs(out.width_m - dw) <= 0.5 ? "same" : out.width_m < dw ? "narrower" : "wider";
        return json({ ok: true, r: out }, 200, cors);
      };
      // 전국 공유 저장: 같은 자리(약 10m)는 한 번 읽으면 180일 동안 누구든 다시 읽지 않고 씀 (KV REPORTS, 키 sw2:위도,경도)
      const la = Number(b && b.lat), lo = Number(b && b.lng);
      const ck = (la > 32 && la < 40 && lo > 123 && lo < 133) ? "sw2:" + la.toFixed(4) + "," + lo.toFixed(4) : null;
      if (ck && env.REPORTS) {
        try { const hit = await env.REPORTS.get(ck, "json"); if (hit) return finish(Object.assign(hit, { cached: true })); } catch (e) {}
      }
      if (!env.ANTHROPIC_API_KEY) return json({ ok: false, error: "ai_key_missing" }, 500, cors);
      const img = String((b && b.img) || "");
      if (!img) return json({ ok: false, error: "need_img" }, 200, cors);   // 저장된 결과가 없으면 앱이 사진을 만들어 다시 보냄
      const mpp = Number(b && b.mpp);
      if (img.length > 900000 || !(mpp > 0.05 && mpp < 2)) return json({ ok: false, error: "bad_input" }, 400, cors);
      const SYS = "당신은 위성사진에서 좁은 도로의 폭을 읽는 보조 도구입니다. 사진 한가운데 빨간 십자(+)가 있는 길을 봅니다. 분홍 자 A~E는 길에 직각이고 8m 간격, 자 하나의 전체 길이는 14m, 눈금은 1m마다(5m마다 긴 눈금)입니다. 하늘색 선은 지도의 도로 선이라 실제 길과 몇 m 어긋날 수 있습니다. 자 B, C, D 세 개에서 각각 두 값을 눈금을 세어 0.5m 단위로 읽으세요. 1) edge: 길 바닥(포장이나 다져진 바닥)의 왼쪽 끝에서 오른쪽 끝까지. 담, 축대, 도랑, 풀, 밭, 마당, 지붕, 보도(인도)는 넣지 않습니다. 건물 그림자는 길일 수도 담일 수도 있으니 앞뒤를 보고 정하세요. 넓게 어림하지 말고 확실히 길바닥인 곳만 세세요. 2) pass: edge에서 길가에 세워진 차가 차지한 폭(차 한 대 약 2m)을 뺀, 소방차가 실제로 지나갈 수 있는 폭. 그 자 바로 위에 차가 없어도 앞뒤 5m 안에 길가 주차 차가 있으면 뺍니다. 차가 없으면 edge와 같습니다. parked는 이 길의 길가 주차입니다. 읽을 수 없는 자는 null로 하고 억지로 추측하지 마세요. 반드시 JSON 한 개만 출력하세요: {\"edge\": [B, C, D], \"pass\": [B, C, D], \"parked\": \"없음\"|\"한쪽\"|\"양쪽\", \"surface\": \"포장\"|\"비포장\"|\"불명\"}";
      // 자료 폭(dw)은 AI에게 알려 주지 않는다: 그 숫자를 따라 읽으면 서로 맞춰 보는 의미가 없음. 비교는 아래에서 서버가 함
      const userTxt = "mpp=" + mpp.toFixed(3) + "m/픽셀" + (nm ? ", 도로명=" + nm : "");
      // 먼저 3번 따로 읽어 '좁다'로 폭·주차·노면이 모두 맞으면 끝내고, 넓다고 나오거나 엇갈리면 2번 더 읽어 3번 이상 1m 안에 모일 때만 숫자를 낸다(아니면 확인 불가)
      const body = JSON.stringify({
        model: env.SAT_MODEL || "claude-sonnet-5-5", max_tokens: 400, system: SYS,
        messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: img } }, { type: "text", text: userTxt }] }],
      });
      const one = async () => {
        try {
          const r = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
            body,
          });
          if (!r.ok) return null;
          const jj = await r.json();
          const txt = (jj.content || []).map((c) => c.text || "").join("");
          const mm = txt.match(/\{[\s\S]*\}/);
          return mm ? JSON.parse(mm[0]) : null;
        } catch (e) { return null; }
      };
      let runs = (await Promise.all([one(), one(), one()])).filter(Boolean);
      if (!runs.length) return json({ ok: false, error: "ai_failed" }, 502, cors);
      // 한 번 읽은 값: edge는 자 셋의 가운데 값, pass(주차된 차를 뺀 폭)는 자 셋 중 가장 좁은 값
      const vals = (a) => (Array.isArray(a) ? a : []).filter((v) => typeof v === "number" && v > 0).sort((p, q) => p - q);
      const fill = (x) => { const e = vals(x.edge), p = vals(x.pass); x.edge_m = e.length ? e[(e.length - 1) >> 1] : null; x.width_m = p.length ? p[0] : x.edge_m; };
      runs.forEach(fill);
      const agree = (key) => {   // 1m 안에 가장 많이 모인 값들의 가운데(아래쪽) 값
        const nums = vals(runs.map((x) => x[key])); let best = [];
        for (const v of nums) { const g = nums.filter((w) => w >= v && w <= v + 1); if (g.length > best.length) best = g; }
        return best.length >= 3 ? { v: best[(best.length - 1) >> 1], g: best } : null;
      };
      const same = (g) => runs.every((x) => g(x) === g(runs[0])), isPark = (x) => x.parked === "한쪽" || x.parked === "양쪽";
      const w3 = agree("width_m");
      if (runs.length < 3 || !w3 || w3.v >= 4 || (dw > 0 && w3.v > dw + 1) || !same(isPark) || !same((x) => x.surface === "비포장")) {
        const more = (await Promise.all([one(), one()])).filter(Boolean); more.forEach(fill); runs = runs.concat(more);
      }
      const pw = agree("width_m"), ew = agree("edge_m");
      const cars = runs.filter((x) => x.parked === "한쪽" || x.parked === "양쪽").length;
      const unpaved = runs.filter((x) => x.surface === "비포장").length;
      const out = { width_m: pw ? pw.v : null, edge_m: ew ? ew.v : null, parked: cars * 2 > runs.length, surface: unpaved * 2 > runs.length ? "비포장" : pw ? "포장" : "불명", agree: !!pw, n: runs.length,
        note: pw ? runs.length + "번 중 " + pw.g.length + "번 일치" : "읽을 때마다 달라 확인 불가" };
      if (pw) out.range = [pw.g[0], pw.g[pw.g.length - 1]];
      // 병목 의심(미확정): 3.5m 이하로 읽은 값이 한 번이라도 있고, 합의값이 없거나 그 값보다 0.5m 넘게 좁게 읽었을 때만 표시
      if (out.surface !== "비포장") {
        const all = runs.filter((x) => typeof x.width_m === "number" && x.width_m > 0).map((x) => x.width_m);
        const narrow = all.some((w) => w <= 3.5);
        out.suspect = narrow && (!out.agree || (out.width_m != null && all.some((w) => w < out.width_m - 0.5)));
      } else out.suspect = false;
      if (ck && env.REPORTS) {
        try { await env.REPORTS.put(ck, JSON.stringify(out), { expirationTtl: (out.width_m != null || out.surface === "비포장" ? 180 : 30) * 86400 }); } catch (e) {}   // 판독 불가는 30일 뒤 다시 읽음
      }
      return finish(out);
    }

    if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405, cors);

    // ---- OSRM 램프 경로 프록시: GET /osrm/route/v1/driving/... (OSRM 데모 서버로 전달) ----
    if (url.pathname.startsWith("/osrm/")) {
      const path = url.pathname.slice(6) + url.search;
      // 두 서버를 차례로 시도 (앞 서버가 실패하거나 경로를 못 찾으면 다음 서버)
      const hosts = ["https://router.project-osrm.org/", "https://routing.openstreetmap.de/routed-car/"];
      let last = null;
      for (const h of hosts) {
        try {
          const r = await fetch(h + path, { headers: { "User-Agent": "geumsan-road/1.0" }, cf: { cacheTtl: 60 } });
          const txt = await r.text();
          let ok = false;
          try { ok = r.status === 200 && JSON.parse(txt).code === "Ok"; } catch (e) {}
          last = { status: r.status, txt };
          if (ok) return new Response(txt, { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
        } catch (e) {}
      }
      if (last) return new Response(last.txt, { status: last.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
      return json({ ok: false, error: "osrm_unreachable" }, 502, cors);
    }

    // ---- OSM 도로 조회: GET /osm?s=&w=&n=&e= (도로 자료에 없는 길이 실제로 있는지 확인용) ----
    if (url.pathname === "/osm") {
      const s = parseFloat(q.get("s")), ww = parseFloat(q.get("w")), n = parseFloat(q.get("n")), e = parseFloat(q.get("e"));
      if (![s, ww, n, e].every(Number.isFinite) || n - s > 0.02 || e - ww > 0.02) return json({ ok: false, error: "bad_bbox" }, 400, cors);
      const ql = `[out:json][timeout:10];way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|track|living_street|road|path)$"](${s},${ww},${n},${e});out geom tags;`;
      let rr = null;
      const t0 = Date.now();
      for (const host of ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://overpass.private.coffee/api/interpreter"]) {
        if (Date.now() - t0 > 4500) break;   // 전체 5초 안쪽에서만 다음 서버를 시도
        try {
          const r1 = await fetch(host, {
            signal: AbortSignal.timeout(3500),
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "geumsan-road/1.0" },
            body: "data=" + encodeURIComponent(ql),
            cf: { cacheTtl: 86400, cacheEverything: true },
          });
          if (r1.ok) { rr = r1; break; }
        } catch (er) {}
      }
      if (!rr) return json({ ok: false, error: "osm_unreachable" }, 502, cors);
      let jo;
      try { jo = await rr.json(); } catch (er) { return json({ ok: false, error: "osm_parse" }, 502, cors); }
      const ways = (jo.elements || []).filter((x) => x.type === "way" && x.geometry).slice(0, 300).map((x) => ({ hw: x.tags?.highway || "", g: x.geometry.map((p) => [p.lat, p.lon]) }));
      return json({ ok: true, ways }, 200, cors);
    }

    // ---- 길찾기 엔드포인트: GET /route ----
    if (url.pathname === "/route" && q.get("engine") === "tmap") {
      // 티맵 자동차 경로안내 (무료 요금제 하루 1,000건): 카카오 경로와 같은 모양으로 돌려줌 (비교용 후보)
      if (!env.TMAP_KEY) return json({ ok: false, error: "tmap_key_not_configured" }, 500, cors);
      const o2 = (q.get("origin") || "").split(",").map(Number);
      const d2 = (q.get("destination") || "").split(",").map(Number);
      if (o2.length !== 2 || d2.length !== 2 || [...o2, ...d2].some((v) => !isFinite(v))) {
        return json({ ok: false, error: "missing_origin_or_destination" }, 400, cors);
      }
      let tr;
      try {
        tr = await fetch("https://apis.openapi.sk.com/tmap/routes?version=1&format=json", {
          method: "POST",
          headers: { appKey: env.TMAP_KEY, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            startX: String(o2[0]), startY: String(o2[1]), endX: String(d2[0]), endY: String(d2[1]),
            reqCoordType: "WGS84GEO", resCoordType: "WGS84GEO", searchOption: q.get("so") || "0",
          }),
        });
      } catch (e) {
        return json({ ok: false, error: "route_upstream_unreachable" }, 502, cors);
      }
      if (!tr.ok) return json({ ok: false, error: "route_upstream_http_" + tr.status }, 502, cors);
      const tj = await tr.json();
      const feats = Array.isArray(tj?.features) ? tj.features : [];
      const sum = (feats.find((f) => f?.properties && f.properties.totalDistance !== undefined) || {}).properties || {};
      const tpath = [];
      for (const f of feats) {
        if (f?.geometry?.type !== "LineString") continue;
        for (const c of f.geometry.coordinates || []) {
          const lng = Number(c[0]), lat = Number(c[1]);
          const prev = tpath[tpath.length - 1];
          if (isFinite(lat) && isFinite(lng) && (!prev || prev.lat !== lat || prev.lng !== lng)) tpath.push({ lat, lng });
        }
      }
      if (tpath.length < 2) return json({ ok: false, error: "route_failed" }, 502, cors);
      return json({ ok: true, distance: Number(sum.totalDistance || 0), duration: Number(sum.totalTime || 0), tailUnnamedM: 0, path: tpath }, 200, cors);
    }

    if (url.pathname === "/route") {
      if (!env.KAKAO_REST_API_KEY) {
        return json({ ok: false, error: "kakao_key_not_configured" }, 500, cors);
      }

      const routeOrigin = q.get("origin") || "";
      const destination = q.get("destination") || "";
      const priority = q.get("priority") || "TIME";
      const waypoints = q.get("waypoints") || "";
      const avoid = q.get("avoid") || "";
      const alt = q.get("alt") === "1";   // 시험용: 대안 경로까지 받아 요약만 돌려줌

      if (!routeOrigin || !destination) {
        return json({ ok: false, error: "missing_origin_or_destination" }, 400, cors);
      }

      const kakaoUrl = new URL(KAKAO_ROUTE_URL);
      kakaoUrl.search = new URLSearchParams({
        origin: routeOrigin,
        destination,
        priority,
        ...(waypoints ? { waypoints } : {}),
        ...(avoid ? { avoid } : {}),
        ...(alt ? { alternatives: "true" } : {}),
      }).toString();

      let kakaoRes;
      try {
        kakaoRes = await fetch(kakaoUrl.toString(), {
          headers: {
            Authorization: `KakaoAK ${env.KAKAO_REST_API_KEY}`,
            "Content-Type": "application/json",
          },
        });
      } catch (e) {
        return json({ ok: false, error: "route_upstream_unreachable" }, 502, cors);
      }

      if (!kakaoRes.ok) {
        return json({ ok: false, error: "route_upstream_http_" + kakaoRes.status }, 502, cors);
      }

      const raw = await kakaoRes.json();
      if (alt) {
        return json(
          {
            ok: true,
            routes: (raw?.routes || []).map((r) => {
              const names = [];
              for (const sec of r.sections || []) for (const rd of sec.roads || []) {
                const n = rd.name && String(rd.name).trim() ? String(rd.name).trim() : "(이름없음)";
                if (names[names.length - 1] !== n) names.push(n);
              }
              return { code: r.result_code, distance: r.summary?.distance ?? 0, duration: r.summary?.duration ?? 0, names };
            }),
          },
          200,
          cors
        );
      }
      const route = raw?.routes?.[0];
      if (!route || route.result_code !== 0) {
        return json(
          {
            ok: false,
            error: "route_failed",
            code: route?.result_code ?? null,
            message: route?.result_msg ?? null,
          },
          502,
          cors
        );
      }

      // vertexes([lng, lat, lng, lat, ...])를 { lat, lng } 좌표 배열로 정리
      const path = [];
      const unnamedR = [];   // 도로명이 비어 있는 구간(path 인덱스 범위)
      for (const sec of route.sections || []) {
        for (const road of sec.roads || []) {
          const v = road.vertexes || [];
          const i0 = path.length;
          if (!road.name || !String(road.name).trim()) unnamedR.push([i0, i0 + v.length / 2]);
          for (let i = 0; i + 1 < v.length; i += 2) {
            const lng = v[i];
            const lat = v[i + 1];
            const prev = path[path.length - 1];
            if (!prev || prev.lat !== lat || prev.lng !== lng) {
              path.push({ lat, lng });
            }
          }
        }
      }

      // 목적지 앞 500m 중 도로명이 없는 길의 길이(m) (끝에서부터 500m 구간만 계산해 서버 부담을 줄임)
      let tailUnnamedM = 0;
      try {
        const cy = Math.cos((path[path.length - 1].lat * Math.PI) / 180);
        let acc = 0, ts = path.length - 1;
        const seg = (k) => Math.hypot((path[k].lng - path[k - 1].lng) * 111320 * cy, (path[k].lat - path[k - 1].lat) * 110540);
        for (; ts > 0; ts--) { acc += seg(ts); if (acc >= 500) break; }
        const tr = unnamedR.filter((r) => r[1] > ts);
        if (tr.length) for (let k = Math.max(1, ts); k < path.length; k++) if (tr.some((r) => k >= r[0] && k < r[1])) tailUnnamedM += seg(k);
      } catch (e) {}

      return json(
        {
          ok: true,
          distance: route.summary?.distance ?? 0,
          duration: route.summary?.duration ?? 0,
          tailUnnamedM: Math.round(tailUnnamedM),
          path,
        },
        200,
        cors
      );
    }

    // ---- 기존 건축물대장 처리 (GET /?op=...) ----
    if (!env.SERVICE_KEY) return json({ ok: false, error: "server_not_configured" }, 500, cors);

    const op = OPS[q.get("op")];
    if (!op) return json({ ok: false, error: "invalid_op" }, 400, cors);

    const sigunguCd = q.get("sigunguCd") || "";
    const bjdongCd = q.get("bjdongCd") || "";
    if (!/^\d{5}$/.test(sigunguCd) || !/^\d{5}$/.test(bjdongCd)) {
      return json({ ok: false, error: "invalid_region_code" }, 400, cors);
    }

    const bunRaw = q.get("bun") || "";
    const jiRaw = q.get("ji") || "0";
    if (!/^\d{1,4}$/.test(bunRaw) || !/^\d{1,4}$/.test(jiRaw)) {
      return json({ ok: false, error: "invalid_lot_number" }, 400, cors);
    }

    const platGbCd = q.get("platGbCd") || "0";
    if (!["0", "1"].includes(platGbCd)) return json({ ok: false, error: "invalid_platGbCd" }, 400, cors);

    const numOfRows = Math.min(Math.max(parseInt(q.get("numOfRows") || "100", 10) || 100, 1), 500);
    const pageNo = Math.max(parseInt(q.get("pageNo") || "1", 10) || 1, 1);

    const cache = caches.default;
    const cacheKey = new Request(
      `https://cache.local/${q.get("op")}/${sigunguCd}/${bjdongCd}/${platGbCd}/${bunRaw.padStart(4, "0")}/${jiRaw.padStart(4, "0")}/${numOfRows}/${pageNo}`,
      { method: "GET" }
    );
    const hit = await cache.match(cacheKey);
    if (hit) {
      const h = new Headers(hit.headers);
      Object.entries(cors).forEach(([k, v]) => h.set(k, v));
      h.set("X-Cache", "HIT");
      return new Response(hit.body, { status: hit.status, headers: h });
    }

    const upstream = new URL(BASE + op);
    upstream.search = new URLSearchParams({
      serviceKey: env.SERVICE_KEY,
      sigunguCd,
      bjdongCd,
      platGbCd,
      bun: bunRaw.padStart(4, "0"),
      ji: jiRaw.padStart(4, "0"),
      numOfRows: String(numOfRows),
      pageNo: String(pageNo),
      _type: "json",
    }).toString();

    let res;
    try {
      res = await fetch(upstream.toString(), { headers: { Accept: "application/json" } });
    } catch (e) {
      return json({ ok: false, error: "upstream_unreachable" }, 502, cors);
    }
    if (!res.ok) return json({ ok: false, error: "upstream_http_" + res.status }, 502, cors);

    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      console.log("upstream_not_json", text.slice(0, 300));
      return json({ ok: false, error: "upstream_not_json" }, 502, cors);
    }

    const header = data?.response?.header;
    if (!header || String(header.resultCode) !== "00") {
      return json(
        { ok: false, error: "upstream_error", code: header?.resultCode ?? null, message: header?.resultMsg ?? null },
        502,
        cors
      );
    }

    const body = data.response.body || {};
    let items = body.items?.item ?? [];
    if (!Array.isArray(items)) items = [items];

    const out = {
      ok: true,
      total: Number(body.totalCount || 0),
      page: pageNo,
      items,
    };

    const ttl = items.length ? TTL_FOUND : TTL_EMPTY;
    const response = json(out, 200, { ...cors, "Cache-Control": `public, max-age=${ttl}`, "X-Cache": "MISS" });
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(heliCron(env));   // 자동 실행 시각: 0 0-12 * * * (한국시간 9시~21시 매시 정각)
  },
};

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}
const ADMIN_HTML = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>신고 목록</title>
<style>body{font:15px sans-serif;margin:14px;background:#f8fafc}input,button{font:inherit;padding:8px 10px}table{border-collapse:collapse;width:100%;margin-top:12px;background:#fff}td,th{border:1px solid #cbd5e1;padding:6px 8px;text-align:left}th{background:#e2e8f0}</style></head><body>
<h3>신고 목록</h3><input id="k" type="password" placeholder="비밀번호"> <button id="go">보기</button> <span id="m"></span>
<table id="t"></table>
<script>
const K={narrow:"실제로 더 좁음",wide:"실제로 더 넓음",dead:"막다른 길/통행 불가",nowarn:"경고가 안 뜸"};
const t=document.getElementById("t"),m=document.getElementById("m"),ki=document.getElementById("k");
async function load(){m.textContent="";const r=await fetch("/admin/list",{method:"POST",body:JSON.stringify({key:ki.value})});
if(!r.ok){m.textContent="비밀번호가 틀렸습니다";t.innerHTML="";return}
const d=await r.json();d.items.sort((a,b)=>b.count-a.count);t.innerHTML="";
const h=t.insertRow();["횟수","도로","종류","위치","삭제"].forEach(x=>{const c=document.createElement("th");c.textContent=x;h.appendChild(c)});
d.items.forEach(i=>{const row=t.insertRow();row.insertCell().textContent=i.count;row.insertCell().textContent=i.rn;row.insertCell().textContent=K[i.kind]||i.kind;
const c=row.insertCell(),a=document.createElement("a");a.href="https://map.kakao.com/link/map/"+encodeURIComponent(i.rn)+","+i.lat+","+i.lng;a.target="_blank";a.textContent=i.lat+", "+i.lng;c.appendChild(a);
const dc=row.insertCell(),b=document.createElement("button");b.textContent="삭제";b.onclick=async()=>{if(!confirm("삭제할까요?"))return;await fetch("/admin/del",{method:"POST",body:JSON.stringify({key:ki.value,id:i.id})});load()};dc.appendChild(b)});
if(!d.items.length)m.textContent="신고가 없습니다"}
document.getElementById("go").onclick=load;
</script></body></html>`;

function kmaGrid(lat, lng) {
  const RE = 6371.00877, GRID = 5.0, SLAT1 = 30.0, SLAT2 = 60.0, OLON = 126.0, OLAT = 38.0, XO = 43, YO = 136;
  const D = Math.PI / 180;
  const re = RE / GRID, s1 = SLAT1 * D, s2 = SLAT2 * D, olon = OLON * D, olat = OLAT * D;
  let sn = Math.tan(Math.PI * 0.25 + s2 * 0.5) / Math.tan(Math.PI * 0.25 + s1 * 0.5);
  sn = Math.log(Math.cos(s1) / Math.cos(s2)) / Math.log(sn);
  let sf = Math.tan(Math.PI * 0.25 + s1 * 0.5);
  sf = Math.pow(sf, sn) * Math.cos(s1) / sn;
  let ro = Math.tan(Math.PI * 0.25 + olat * 0.5);
  ro = re * sf / Math.pow(ro, sn);
  let ra = Math.tan(Math.PI * 0.25 + lat * D * 0.5);
  ra = re * sf / Math.pow(ra, sn);
  let th = lng * D - olon;
  if (th > Math.PI) th -= 2 * Math.PI;
  if (th < -Math.PI) th += 2 * Math.PI;
  th *= sn;
  return { nx: Math.floor(ra * Math.sin(th) + XO + 0.5), ny: Math.floor(ro - ra * Math.cos(th) + YO + 0.5) };
}

// ===== 소방항공 일일실적 자동수집 =====
const NFA = "https://www.nfa.go.kr";
const NFA_BOARD = "bbs_0000000000002392";
const SIDO = ["중앙","서울","부산","대구","인천","광주","대전","울산","경기","강원","충북","충남","전북","전남","경북","경남","제주"];

async function unzipEntry(buf, want) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  let e = u8.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("zip_eocd");
  let p = dv.getUint32(e + 16, true);
  const n = dv.getUint16(e + 10, true);
  for (let i = 0; i < n; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
    if (name === want) {
      const lnl = dv.getUint16(off + 26, true), lxl = dv.getUint16(off + 28, true);
      const data = u8.subarray(off + 30 + lnl + lxl, off + 30 + lnl + lxl + csize);
      if (method === 0) return new TextDecoder().decode(data);
      const ds = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return await new Response(ds).text();
    }
    p += 46 + nl + xl + cl;
  }
  throw new Error("zip_entry_missing");
}

// 표 → 행별 셀 텍스트
function hwpxRows(xml) {
  const rows = [];
  for (const tr of xml.split(/<hp:tr[ >]/).slice(1)) {
    const cells = [];
    for (const tc of tr.split(/<hp:tc[ >]/).slice(1)) {
      const t = [...tc.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join("").replace(/\s+/g, "");
      cells.push(t);
    }
    rows.push(cells);
  }
  return rows;
}

function parseHeli(xml) {
  const rows = hwpxRows(xml);
  const find = k => rows.find(r => r[0] && r[0].includes(k) && r.length >= 17);
  const bo = find("보유"), un = find("운항"), mt = find("정비");
  if (!bo || !un || !mt) throw new Error("table_not_found");
  const tail = r => r.slice(-17).map(v => parseInt(v, 10));
  const B = tail(bo), U = tail(un), M = tail(mt), out = {};
  SIDO.forEach((s, i) => { out[s] = { own: B[i], fly: U[i], mnt: M[i] }; });
  return out;
}

async function nfaGet(path) {
  const r = await fetch(NFA + path, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Language": "ko-KR,ko;q=0.9", "Referer": "https://www.nfa.go.kr/nfa/news/firesafe/dailyresult" }, cf: { cacheTtl: 0 }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error("nfa_http_" + r.status + " " + path);
  return r;
}

// 소방청이 보낸 내용이 이상할 때 무엇이 왔는지 한 줄로 적음 (상태, 종류, 크기, 앞부분 글)
function heliWhat(r, body) {
  const isText = typeof body === "string";
  const raw = isText ? body : new TextDecoder().decode(new Uint8Array(body).subarray(0, 6000));
  const txt = raw.slice(0, 20000).replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ").replace(/[^\x20-\x7e\uac00-\ud7a3]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return " / " + r.status + " " + (r.headers.get("content-type") || "-") + " " + (isText ? body.length + "자" : body.byteLength + "B") + " / " + txt;
}

// 받기 기록: 최근 30건만 남김 (성공 "ok", 실패는 이유)
async function heliLog(env, msg) {
  try {
    const lg = (await env.REPORTS.get("heli:log", "json")) || [];
    lg.unshift({ at: Date.now(), msg });
    await env.REPORTS.put("heli:log", JSON.stringify(lg.slice(0, 30)));
  } catch (e) {}
}

// 매시 자동 실행: 오늘 자료를 이미 받았으면 쉬고, 아니면 30초 간격으로 세 번까지
async function heliCron(env) {
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
  const st = await env.REPORTS.get("heli:status", "json");
  if (st && st.date >= today) return st;
  return await refreshHeliSafe(env, 3);
}

// 실패하면 다시 시도하고, 끝까지 안 되면 이유와 시각을 heli:err에 남김
async function refreshHeliSafe(env, tries, waitMs = 30000) {
  let msg = "";
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((ok) => setTimeout(ok, waitMs));
    try {
      const st = await refreshHeli(env);
      if (await env.REPORTS.get("heli:err")) await env.REPORTS.delete("heli:err");
      await heliLog(env, "ok " + st.date + (i ? " (" + (i + 1) + "번째)" : ""));
      return st;
    } catch (e) { msg = String((e && e.message) || e).slice(0, 300); }
  }
  await heliLog(env, msg);
  try { await env.REPORTS.put("heli:err", JSON.stringify({ at: Date.now(), msg, tries })); } catch (e) {}
  return null;
}

async function refreshHeli(env) {
  const lr = await nfaGet(`/nfa/news/firesafe/dailyresult`), list = await lr.text();
  const ids = [...list.matchAll(/cntId=(\d+)/g)].map(m => +m[1]);
  if (!ids.length) throw new Error("no_posts" + heliWhat(lr, list));
  const cnt = Math.max(...ids);
  const dr = await nfaGet(`/nfa/news/firesafe/dailyresult?boardId=${NFA_BOARD}&mode=view&cntId=${cnt}`), det = await dr.text();
  const m = det.match(/Jnit_boardDownload\(\s*'\s*(\/board\/file\/[^'\s;]+)[^']*'[\s\S]{0,400}?class="fileOnm">([^<]*\.hwpx)/);
  if (!m) throw new Error("hwpx_link_not_found" + heliWhat(dr, det));
  const dm = m[2].match(/(\d{8})/);
  const date = dm ? dm[1] : "";
  const prev = env.REPORTS ? await env.REPORTS.get("heli:status", "json") : null;
  if (prev && prev.cnt === cnt && prev.date === date) { prev.checked = Date.now(); await env.REPORTS.put("heli:status", JSON.stringify(prev)); return prev; }
  const fr = await nfaGet(m[1]), buf = await fr.arrayBuffer();
  let xml;
  try { xml = await unzipEntry(buf, "Contents/section0.xml"); } catch (e) { throw new Error(String((e && e.message) || e) + heliWhat(fr, buf)); }
  const st = { date, cnt, checked: Date.now(), sido: parseHeli(xml) };
  await env.REPORTS.put("heli:status", JSON.stringify(st));
  return st;
}
