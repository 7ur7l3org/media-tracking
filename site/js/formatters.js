/* js/formatters.js */

async function fetchUnitSymbol(unitQid) {
    try {
      const url = "https://www.wikidata.org/wiki/Special:EntityData/" + unitQid + ".json";
      const data = await persistentCachedJSONFetch(url);
      const entity = data.entities[unitQid];
      if (entity && entity.claims && entity.claims.P5061 && entity.claims.P5061.length > 0) {
        const symbolClaim = entity.claims.P5061[0];
        if (symbolClaim.mainsnak && symbolClaim.mainsnak.datavalue) {
          let symbol = symbolClaim.mainsnak.datavalue.value;
          if (typeof symbol === "object" && symbol.text) {
            return symbol.text;
          }
          return symbol;
        }
      }
    } catch (e) {
      console.error(e);
    }
    return null;
  }
  
  async function formatQuantityValue(value) {
    let amount = value.amount;
    if (amount.startsWith("+")) amount = amount.slice(1);
    let unit = value.unit;
    if (unit === "1") {
      return amount;
    } else {
      let unitQid = unit.split("/").pop();
      let unitSymbol = await fetchUnitSymbol(unitQid);
      if (unitSymbol) {
        return amount + " " + `<a href="https://www.wikidata.org/wiki/${unitQid}" target="_blank">${unitSymbol}</a>`;
      } else {
        return amount + " " + `<a href="https://www.wikidata.org/wiki/${unitQid}" target="_blank">${unitQid}</a>`;
      }
    }
  }
  
  async function formatTimeValue(value) {
    let timeStr = String(value.time || "");
    const isBce = timeStr.startsWith("-");
    if (timeStr.startsWith("+") || timeStr.startsWith("-")) timeStr = timeStr.slice(1);
    const precision = Number(value.precision ?? 11);
    const calendarQid = String(value.calendarmodel || "").split("/").pop();
    const m = timeStr.match(/^(\d{4,})-(\d{2})-(\d{2})/);
    let display = timeStr;
    if (m) {
      const [, y, mo, da] = m;
      const year = isBce ? `${Number(y)} BCE` : y;
      if (precision >= 11 && da !== "00" && mo !== "00") display = `${year}-${mo}-${da}`;
      else if (precision === 10 && mo !== "00") display = `${year}-${mo}`;
      else display = year;
    }
    const rawDetail = `${value.time} (tz: ${value.timezone}, precision: ${precision}, calendar: ${calendarQid})`;
    return `<span class="prop-time" title="${rawDetail}">${display}</span>`;
  }
  
  async function formatWikidataValue(value) {
    if (typeof value !== "object") return String(value);
    if ("amount" in value && "unit" in value) {
      return await formatQuantityValue(value);
    }
    if ("text" in value && "language" in value) {
      return value.text;
    }
    if ("time" in value) {
      return await formatTimeValue(value);
    }
    return JSON.stringify(value);
  }
  