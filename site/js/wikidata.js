/* js/wikidata.js */

function chunkArray(arr, chunkSize) {
    const chunks = [];
    for (let i = 0; i < arr.length; i += chunkSize) {
      chunks.push(arr.slice(i, i + chunkSize));
    }
    return chunks;
  }
  
  function fetchWikidataItemLabels(itemIds) {
    if (itemIds.length === 0) return Promise.resolve({});
    const chunks = chunkArray(itemIds, 50);
    const requests = chunks.map(chunk => {
      const url = "https://www.wikidata.org/w/api.php?action=wbgetentities&ids=" +
                  chunk.join("|") +
                  "&props=labels&format=json&origin=*";
      return persistentCachedJSONFetch(url)
        .then(data => {
          const pick = window.yew?.pickLabel || ((obj, fb) => obj?.en?.value || obj?.mul?.value || fb);
          const mapping = {};
          if (data.entities) {
            for (let id in data.entities) {
              const lbl = pick(data.entities[id].labels, "");
              if (lbl) mapping[id] = lbl;
            }
          }
          return mapping;
        });
    });
    return Promise.all(requests).then(results => {
      return results.reduce((acc, curr) => Object.assign(acc, curr), {});
    }).catch(err => {
      console.error("Error in fetchWikidataItemLabels:", err);
      return {};
    });
  }
  
  function fetchWikidataEntities(itemIds) {
    if (itemIds.length === 0) return Promise.resolve({});
    const url = "https://www.wikidata.org/w/api.php?action=wbgetentities&ids=" +
                itemIds.join("|") + "&props=labels|descriptions&format=json&origin=*";
    return persistentCachedJSONFetch(url)
      .then(data => {
        const pick = window.yew?.pickLabel || ((obj, fb) => obj?.en?.value || obj?.mul?.value || fb);
        const mapping = {};
        if (data.entities) {
          for (let id in data.entities) {
            const ent = data.entities[id];
            mapping[id] = {
              label: pick(ent.labels, id),
              description: pick(ent.descriptions, "")
            };
          }
        }
        return mapping;
      })
      .catch(err => {
        console.error("Error fetching entities:", err);
        return {};
      });
  }
  
  function fetchEntitiesClaims(itemIds) {
    if (itemIds.length === 0) return Promise.resolve({});
    const url = "https://www.wikidata.org/w/api.php?action=wbgetentities&ids=" +
                itemIds.join("|") + "&props=claims&format=json&origin=*";
    return persistentCachedJSONFetch(url)
      .then(data => data.entities || {})
      .catch(err => {
        console.error("Error fetching entities claims:", err);
        return {};
      });
  }
  
  function fetchPropertyDefinitions(propIDs) {
    const chunks = chunkArray(propIDs, 50);
    const requests = chunks.map(chunk => {
      const url = "https://www.wikidata.org/w/api.php?action=wbgetentities&ids=" +
                  chunk.join("|") + "&languages=en&props=labels|claims&format=json&origin=*";
      return persistentCachedJSONFetch(url)
        .then(data => {
          const mapping = {};
          if (data.entities) {
            for (let id in data.entities) {
              const ent = data.entities[id];
              const label = (ent.labels && ent.labels.en) ? ent.labels.en.value : id;
              const formatterRules = window.yew?.render?.extractFormatterRules
                ? window.yew.render.extractFormatterRules(ent.claims?.P1630)
                : [];
              const formatter = formatterRules.find(r => r.rank === 'preferred')?.url || formatterRules[0]?.url || getPropertyFormatter(ent);
              mapping[id] = { label, formatter, formatterRules, claims: ent.claims };
            }
          }
          return mapping;
        })
        .catch(error => {
          console.error("Error fetching property definitions:", error);
          return {};
        });
    });
    return Promise.all(requests).then(results => results.reduce((acc, curr) => Object.assign(acc, curr), {}));
  }
  
  function getPropertyFormatter(propDef) {
    if (propDef.claims && propDef.claims.P1630 && propDef.claims.P1630.length > 0) {
      const formatterClaim = propDef.claims.P1630[0];
      if (formatterClaim.mainsnak && formatterClaim.mainsnak.datavalue) {
        return formatterClaim.mainsnak.datavalue.value;
      }
    }
    return null;
  }
  
  function getPropertyClosure(propertyIds) {
    if (!propertyIds || propertyIds.length === 0) return Promise.resolve({});
    const useV2 = window.yew && window.yew.getConfig().versions.propertyClosure !== 'v1';
    if (useV2 && window.yew.hierarchyV2) {
      return window.yew.hierarchyV2.getPropertyClosure(propertyIds).catch(err => {
        console.warn("getPropertyClosure v2 failed, degrading gracefully:", err);
        return {};
      });
    }
    const valuesStr = propertyIds.map(id => "wd:" + id).join(" ");
    const query = `
      SELECT ?property ?parent WHERE {
        VALUES ?property { ${valuesStr} }
        ?property wdt:P31/wdt:P279* ?parent .
      }
    `;
    const url = "https://query.wikidata.org/sparql?query=" + encodeURIComponent(query) + "&format=json";
    return persistentCachedJSONFetch(url)
      .then(data => {
        const closure = {};
        data.results.bindings.forEach(binding => {
          const propId = binding.property.value.split("/").pop();
          const parentId = binding.parent.value.split("/").pop();
          if (!closure[propId]) closure[propId] = new Set();
          closure[propId].add(parentId);
        });
        for (let prop in closure) {
          closure[prop] = Array.from(closure[prop]);
        }
        return closure;
      })
      .catch(err => {
        console.warn("getPropertyClosure v1 failed, degrading gracefully:", err);
        return {};
      });
  }
  