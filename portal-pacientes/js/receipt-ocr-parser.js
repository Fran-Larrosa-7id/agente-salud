// Independent label profiles describe only synthetic examples for now.
const profiles = {
  percamb: { username: /^(usuario|dni|documento)$/, password: /^(contrasena|clave|numero de acceso)$/ },
  centrodm: { username: /^(usuario|documento|dni|numero de acceso)$/, password: /^(clave|contrasena|codigo de acceso)$/ },
  rdcchacabuco: { username: /^(usuario|dni|documento)$/, password: /^(numero de acceso|clave|contrasena)$/ },
};
const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
export function parseReceipt(providerId, text) {
  const profile = Object.hasOwn(profiles, providerId) ? profiles[providerId] : undefined;
  const sets = { username: new Set(), password: new Set() };
  if (profile) for (const line of String(text ?? '').slice(0, 15000).split(/\r?\n/)) {
    const pair = /^\s*([^:\t]{1,35})\s*[:\t]\s*(.*?)\s*$/.exec(line);
    if (!pair) continue;
    for (const key of ['username', 'password']) {
      if (profile[key].test(normalize(pair[1]))) sets[key].add(/^[^\s\p{C}]{1,128}$/u.test(pair[2]) ? pair[2] : '');
    }
  }
  return Object.fromEntries(Object.entries(sets).map(([key, values]) => [key, values.size === 1 ? [...values][0] : '']));
}
