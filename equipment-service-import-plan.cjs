"use strict";

const crypto = require("node:crypto");
const text = value => String(value ?? "").trim();
const key = value => text(value).normalize("NFD").replace(/\p{Mark}/gu, "").toLocaleLowerCase("es-GT").replace(/\s+/g, " ");
const slug = value => key(value).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 140);
const list = value => Array.isArray(value) ? value : [];
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(name => `${JSON.stringify(name)}:${stable(value[name])}`).join(",")}}`;
  return JSON.stringify(value);
}
const digest = value => crypto.createHash("sha256").update(stable(value)).digest("hex");
function content(service) {
  // Addresses, run IDs and timestamps describe provenance, not another piece
  // of equipment. Literal values, notes, row order and zero quantities remain
  // part of the comparison; a similar model name never proves equivalence.
  const omit = new Set(["id", "sourceRefs", "quantityRefs", "descriptionRefs", "sourceOrder", "sourceItemIndex", "sourceLocation", "sourceSheet", "sourceTableIndex", "importSource", "sourceCells", "displayGroups"]);
  const clean = value => {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).filter(([name]) => !omit.has(name)).map(([name, entry]) => [name,
      name === "cells" ? list(entry).map(cell => ({ value: cell.value, ...(cell.note !== undefined ? { note: clean(cell.note) } : {}) })) : clean(entry)]));
  };
  return { mainSections: list(service.mainSections).map(section => ({ title: String(section.title ?? ""),
    items: list(section.items).map(item => Array.isArray(item) ? [Number(item[0]), String(item[1] ?? "")]
      : { ...clean(item), quantity: Number(item.quantity), description: String(item.description ?? "") }),
    notes: clean(list(section.notes)), rows: clean(list(section.rows)), ...(section.audioVariant ? { audioVariant: true } : {}) })),
  audioOptions: clean(service.audioOptions || {}), extras: clean(list(service.extras)), notes: clean(service.notes ?? []) };
}
const contentHash = service => digest(content(service));
function revision(catalog) {
  return digest({ version: catalog.version, groups: catalog.groups || [], services: catalog.services || {},
    removedServiceIds: catalog.removedServiceIds || [], retiredServices: catalog.retiredServices || {} });
}
function targets(catalog) {
  return Object.entries(catalog.services || {}).map(([id, service]) => ({ id, name: String(service.name || ""), groupId: String(service.groupId || "") }));
}
function diagnostic(services, catalog) {
  const current = Object.entries(catalog.services || {}), hashes = new Map(current.map(([id, service]) => [id, contentHash(service)]));
  const rows = services.map((service, index) => {
    const matching = current.filter(([, existing]) => key(existing.name) === key(service.name)
      || key(existing.importSource?.sourceName) === key(service.name));
    const groupMatches = list(catalog.groups).filter(group => key(group.label) === key(service.sourceSheet));
    const scoped = groupMatches.length === 1 ? matching.filter(([, existing]) => existing.groupId === groupMatches[0].id) : matching;
    const candidates = scoped.map(([id, existing]) => ({ id, name: String(existing.name || ""), groupId: String(existing.groupId || "") }));
    const status = candidates.length > 1 ? "ambiguous" : candidates.length === 1 ? hashes.get(candidates[0].id) === contentHash(service) ? "same" : "changed" : "new";
    return { index, status, ...(candidates.length === 1 ? { targetId: candidates[0].id } : {}), candidates,
      message: status === "new" ? "Cuadro nuevo." : status === "same" ? "El cuadro ya está cargado con el mismo contenido." : status === "changed"
        ? "El cuadro coincide con un servicio actual y contiene cambios." : "Hay varias coincidencias; elija el cuadro que desea sustituir." };
  });
  return { rows, summary: { added: rows.filter(row => row.status === "new").length, updated: rows.filter(row => row.status === "changed").length,
    unchanged: rows.filter(row => row.status === "same").length, removed: 0 }, blockers: [],
    recommendation: rows.some(row => ["changed", "ambiguous"].includes(row.status)) ? "replace_selected" : "add_new" };
}
function build({ mode = "add_new", services, decisions, catalog, bookKey = "", sourceHash = "" }) {
  if (!["replace_all", "replace_selected", "add_new"].includes(mode)) throw new Error("Elija reemplazar todo, sustituir cuadros o agregar nuevos.");
  if (!Array.isArray(decisions) || decisions.length !== services.length || !decisions.length) throw new Error("Debe indicar el destino de todos los cuadros del archivo.");
  const chosen = new Map();
  for (const decision of decisions) {
    if (!Number.isInteger(decision?.index) || decision.index < 0 || decision.index >= services.length || chosen.has(decision.index)) throw new Error("La selección de cuadros no es válida.");
    if (decision.addAsNew !== undefined && (typeof decision.addAsNew !== "boolean" || mode !== "replace_selected")) throw new Error("La opción de agregar sin sustituir debe ser una decisión válida de Sustituir cuadros.");
    if (decision.addAsNew === true && text(decision.targetId)) throw new Error("No puede agregar un cuadro como nuevo y sustituir otro al mismo tiempo.");
    chosen.set(decision.index, decision);
  }
  const groups = new Map(list(catalog.groups).map(group => [String(group.id || slug(group.label)), { ...group, id: String(group.id || slug(group.label)) }]));
  const current = Object.entries(catalog.services || {}), currentHashes = new Map(current.map(([id, service]) => [id, contentHash(service)]));
  const blockers = [], operations = [], rows = [], assigned = new Set(), sourceIdentities = new Map(), sourceSlugs = new Map();
  const block = message => { if (!blockers.includes(message)) blockers.push(message); };
  for (const [index, service] of services.entries()) {
    const decision = chosen.get(index), name = text(decision.name);
    if (!name || name.length > 240) throw new Error("Escriba un nombre de servicio de hasta 240 caracteres.");
    let groupId = text(decision.groupId);
    if (decision.groupLabel !== undefined) {
      if (groupId) throw new Error("Elija una categoría existente o una nueva.");
      const label = text(decision.groupLabel); groupId = slug(label);
      if (!label || label.length > 200 || !groupId) throw new Error("Escriba un nombre válido para la nueva categoría.");
      if (groups.has(groupId) && key(groups.get(groupId).label) !== key(label)) throw new Error("La nueva categoría coincide con otra categoría distinta.");
      if (!groups.has(groupId)) groups.set(groupId, { id: groupId, label, serviceIds: [] });
    }
    if (!groups.has(groupId)) throw new Error("Seleccione una categoría existente o cree una nueva.");
    const identity = stable([key(name), groupId]);
    if (sourceIdentities.has(identity)) block(`Los cuadros ${sourceIdentities.get(identity) + 1} y ${index + 1} tienen el mismo nombre y categoría. Distíngalos antes de guardar; no se duplicaron ni descartaron filas.`);
    else sourceIdentities.set(identity, index);
    const sourceSlug = stable([slug(name) || "servicio", groupId]);
    if (sourceSlugs.has(sourceSlug) && key(sourceSlugs.get(sourceSlug).name) !== key(name)) {
      block(`Los cuadros ${sourceSlugs.get(sourceSlug).index + 1} y ${index + 1} generan el mismo identificador en esa categoría. Distinga sus nombres antes de guardar; no se descartó ninguna celda.`);
    } else sourceSlugs.set(sourceSlug, { index, name });
    const explicit = text(decision.targetId), addAsNew = decision.addAsNew === true;
    const lineageMatches = current.filter(([, existing]) => existing.groupId === groupId && existing.importSource?.sourceHash === sourceHash && sourceHash
      && (list(service.sourceRefs).length && stable(existing.importSource?.sourceRefs || []) === stable(service.sourceRefs)
        || service.sourceSheet && Number.isInteger(service.sourceTableIndex)
          && existing.importSource?.sourceSheet === service.sourceSheet && existing.importSource?.sourceTableIndex === service.sourceTableIndex));
    let matches = addAsNew ? [] : explicit ? current.filter(([id]) => id === explicit) : lineageMatches.length ? lineageMatches
      : current.filter(([, existing]) => existing.groupId === groupId
        && (key(existing.name) === key(name) || key(existing.importSource?.sourceName) === key(service.name)
          || key(existing.name) === key(service.name)));
    if (explicit && !matches.length) block(`El cuadro ${index + 1} apunta a un servicio que ya no está activo. Vuelva a revisar la selección.`);
    const collision = current.filter(([id, existing]) => existing.groupId === groupId && key(existing.name) === key(name) && (!explicit || id !== explicit));
    if (mode !== "replace_all" && explicit && collision.length) block(`El nombre elegido para el cuadro ${index + 1} ya pertenece a otro servicio de esa categoría.`);
    const candidates = matches.map(([id, existing]) => ({ id, name: String(existing.name || ""), groupId: String(existing.groupId || "") }));
    // A complete replacement is authoritative. Reuse one stable identity and
    // retire the other current copies instead of asking which copy to keep.
    // Ambiguity in partial operations and inside the incoming file still blocks.
    if (mode === "replace_all" && matches.length > 1) {
      const preferredId = slug(name);
      matches = [matches.find(([id]) => id === preferredId) || [...matches].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)[0]];
    }
    let status = "new", targetId = matches[0]?.[0] || "", kind = "add";
    if (addAsNew && collision.length) {
      status = "blocked"; kind = "blocked";
      block(`El cuadro ${index + 1} se pidió agregar sin sustituir, pero su nombre ya existe en esa categoría. Elija otro nombre; no se sustituirá ni duplicará el cuadro actual.`);
    } else if (matches.length > 1) {
      status = "ambiguous"; kind = "blocked"; targetId = "";
      block(`El cuadro ${index + 1} coincide con varios servicios. Elija explícitamente el servicio que desea sustituir.`);
    } else if (targetId) {
      const same = currentHashes.get(targetId) === contentHash(service) && String(catalog.services[targetId].name) === name
        && catalog.services[targetId].groupId === groupId;
      status = same ? "same" : "changed";
      kind = mode === "add_new" ? same ? "keep" : "blocked" : "replace";
      if (kind === "blocked") block(`El cuadro ${index + 1} ya existe con contenido diferente. Use Sustituir cuadros o Reemplazar todo; Agregar nuevos no mezcla versiones.`);
      if (assigned.has(targetId)) block(`Dos cuadros intentan usar el mismo servicio «${catalog.services[targetId].name}». Revise sus destinos.`);
      assigned.add(targetId);
    } else if (explicit) { status = "blocked"; kind = "blocked"; }
    let idBase = slug(name) || "servicio";
    if (kind === "add" && !addAsNew) {
      const retired = Object.entries(catalog.retiredServices || {}).filter(([, existing]) => existing.bookKey === bookKey && bookKey
        && existing.groupId === groupId && key(existing.name) === key(service.name));
      if (retired.length > 1) {
        block(`Hay varias identidades retiradas para el cuadro ${index + 1}. Revise la coincidencia antes de guardar.`);
        status = "ambiguous"; kind = "blocked";
      } else if (retired.length === 1) { targetId = retired[0][0]; kind = "restore"; status = "changed"; }
    }
    if (kind === "add" && !targetId) {
      const currentCollision = catalog.services?.[idBase];
      const collision = currentCollision || operations.find(operation => operation.targetId === idBase && operation.kind !== "blocked");
      // Equal names in different categories are distinct service identities.
      // Use a deterministic category namespace, never an incrementing copy.
      // Full replacement also retires an old, different name with the same
      // slug; it must not force a change to the new source's literal name.
      if (collision && (collision.groupId !== groupId || mode === "replace_all" && currentCollision)) {
        idBase = `${slug(groupId)}--${slug(name) || "servicio"}`.slice(0, 159);
        if (mode === "replace_all" && Object.hasOwn(catalog.services || {}, idBase)) {
          idBase = `servicio-${digest([groupId, key(name)]).slice(0, 40)}`;
        }
      }
    }
    if (kind === "add" && Object.hasOwn(catalog.services || {}, targetId || idBase)) {
      block(`El identificador de «${name}» coincide con otro servicio. Elija otro nombre o un destino explícito; no se creará una copia con sufijo.`);
      status = "blocked"; kind = "blocked";
    }
    if (kind === "add" || kind === "restore") {
      if (assigned.has(targetId || idBase)) {
        block(`Dos cuadros generan el mismo identificador de servicio «${idBase}». Distinga sus nombres antes de guardar; no se descartó ninguna celda.`);
        status = "blocked"; kind = "blocked";
      } else assigned.add(targetId || idBase);
    }
    const operation = { index, kind, name, groupId, targetId: targetId || idBase };
    operations.push(operation);
    rows.push({ index, status, ...(targetId ? { targetId } : {}), candidates,
      message: kind === "keep" ? "Sin cambios: se conservará el cuadro actual, sin duplicarlo." : kind === "restore" ? "Se recuperará su identificador usando únicamente el cuadro completo de este archivo."
        : kind === "replace" ? "Se sustituirá el cuadro completo, sin completar datos con la versión anterior."
        : kind === "add" ? "Se agregará como nuevo tipo de servicio." : "Resuelva la coincidencia antes de guardar." });
  }
  const incomingIds = new Set(operations.filter(operation => operation.kind !== "blocked").map(operation => operation.targetId));
  const sameBook = current.filter(([, service]) => service.importSource?.bookKey === bookKey);
  const removedIds = mode === "replace_all" ? current.filter(([id]) => !incomingIds.has(id)).map(([id]) => id)
    : mode === "replace_selected" ? sameBook.filter(([id]) => !incomingIds.has(id)).map(([id]) => id) : [];
  const summary = { added: operations.filter(operation => operation.kind === "add").length,
    updated: operations.filter(operation => operation.kind === "restore" || operation.kind === "replace" && rows[operation.index].status !== "same").length,
    unchanged: operations.filter(operation => operation.kind === "keep" || operation.kind === "replace" && rows[operation.index].status === "same").length,
    removed: removedIds.length };
  const fingerprint = digest({ revision: revision(catalog), sourceHash, bookKey, mode, operations, removedIds, groups: [...groups.values()].map(group => ({ id: group.id, label: group.label })) });
  return { mode, fingerprint, summary, rows, blockers, recommendation: blockers.length ? "replace_selected" : mode,
    removedTargets: removedIds.map(id => ({ id, name: String(catalog.services[id].name || ""), groupId: String(catalog.services[id].groupId || "") })),
    operations, removedIds, groups: [...groups.values()], catalogRevision: revision(catalog) };
}
module.exports = { build, diagnostic, revision, targets, contentHash, stable };
