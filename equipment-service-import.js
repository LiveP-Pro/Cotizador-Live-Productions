(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.EquipmentServiceImport = api;
})(typeof window === "undefined" ? null : window, function () {
  "use strict";

  const MAX_FILE_SIZE = 15 * 1024 * 1024;
  const NEW_CATEGORY = "__new__";
  const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const EXPORT_FILENAME = "servicios-equipo-editable.xlsx";
  const MODES = Object.freeze({
    replace_all: { label: "Reemplazar todo el catálogo", description: "El archivo será el catálogo completo de tipos de servicio. Se quitarán los cuadros actuales que no estén en esta importación." },
    replace_selected: { label: "Sustituir cuadros existentes", description: "Actualice los cuadros correspondientes. Antes de guardar verá cuáles se sustituyen y cuáles se retiran de la versión anterior del libro." },
    add_new: { label: "Agregar cuadros nuevos", description: "Se agregarán los cuadros nuevos y se conservarán los existentes. Los cuadros idénticos no se duplicarán." },
    once: { label: "Usar esta ocasión", description: "Cargue los cuadros como borradores para este trabajo, sin agregarlos ni sustituirlos en el catálogo permanente. Revise los datos de cada evento antes de confirmar." }
  });
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const string = (value) => value === undefined || value === null ? "" : String(value);
  const escape = (value) => string(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
  const key = (value) => string(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/\s+/g, " ");

  function exportFilename(disposition) {
    const header = string(disposition);
    let name = "";
    const encoded = header.match(/(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i);
    if (encoded) {
      try { name = decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, "")); } catch (_) {}
    }
    if (!name) {
      const plain = header.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"\r\n]*)"|([^;\r\n]*))/i);
      if (plain) name = plain[1] || plain[2] || "";
    }
    name = name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, "").trim();
    return name && !/^\.+$/.test(name) && /\.xlsx$/i.test(name) ? name : EXPORT_FILENAME;
  }

  function accessError(response, action) {
    if (response.status === 401) return "Su sesión terminó. Inicie sesión nuevamente para " + action + ".";
    if (response.status === 403) return "Su cuenta no tiene permiso para " + action + ".";
    return "";
  }

  function sourceSheetFor(preview, service) {
    if (service?.sourceSheet) return string(service.sourceSheet);
    const refs = new Set(service?.sourceRefs || []);
    return string((preview?.sourceCells || []).find((cell) => refs.has(cell.ref) && cell.sheet)?.sheet);
  }

  function sheetGroupsFor(preview) {
    const groups = new Map();
    (preview?.services || []).forEach((service, index) => {
      const sheet = sourceSheetFor(preview, service);
      if (!sheet) return;
      if (!groups.has(sheet)) groups.set(sheet, { name: sheet, indices: [] });
      groups.get(sheet).indices.push(index);
    });
    return [...groups.values()];
  }

  function draftFor(preview, groups = []) {
    return (preview?.services || []).map((service) => {
      const sheet = sourceSheetFor(preview, service);
      const matches = sheet ? groups.filter((group) => key(group.label) === key(sheet)) : [];
      return {
        name: string(service.name).trim(),
        category: matches.length === 1 ? string(matches[0].id) : sheet && !matches.length ? NEW_CATEGORY : "",
        newCategory: sheet && !matches.length ? sheet : ""
      };
    });
  }

  function verificationError(preview) {
    if (!Array.isArray(preview?.services) || !preview.services.length) {
      return "El archivo no contiene cuadros de servicio que se puedan guardar.";
    }
    if (preview?.verification?.complete !== true) {
      return "No se pudo conservar todo el contenido del archivo. Revise las advertencias antes de volver a importarlo.";
    }
    if (!string(preview.importToken).trim()) {
      return "La revisión del archivo no está disponible. Elija el archivo nuevamente.";
    }
    return "";
  }

  function selectionError(preview, selections, groups, options = {}) {
    const invalidPreview = verificationError(preview);
    if (invalidPreview) return invalidPreview;
    if (!Object.hasOwn(MODES, options.mode)) return "Elija qué desea hacer con los cuadros: reemplazar todo, sustituir existentes, agregar nuevos o usar esta ocasión.";
    if (!Array.isArray(selections) || selections.length !== preview.services.length) {
      return "Revise el nombre y la categoría de cada servicio.";
    }
    const categoryIds = new Map((groups || []).map((group) => [string(group.id), string(group.label)]));
    for (let index = 0; index < selections.length; index += 1) {
      const selection = selections[index];
      const prefix = `Servicio ${index + 1}: `;
      if (!string(selection.name).trim()) return `${prefix}escriba un nombre.`;
      if (preview.services[index].nameNeedsReview && key(selection.name) === key(preview.services[index].name)) return `${prefix}el archivo no identifica un nombre propio. Escriba el nombre de este cuadro antes de continuar.`;
      if (options.mode === "once") continue;
      if (selection.category === NEW_CATEGORY) {
        if (!string(selection.newCategory).trim()) return `${prefix}escriba el nombre de la nueva categoría.`;
        if ((groups || []).some((group) => key(group.label) === key(selection.newCategory))) {
          return `${prefix}esa categoría ya existe. Elíjala en la lista.`;
        }
        const categoryId = key(selection.newCategory).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 140);
        if (!categoryId) return `${prefix}escriba un nombre de categoría que incluya letras o números.`;
        if (categoryIds.has(categoryId) && key(categoryIds.get(categoryId)) !== key(selection.newCategory)) {
          return `${prefix}ese nombre coincide con el identificador de otra categoría. Cambie el nombre para mantenerlas separadas.`;
        }
        categoryIds.set(categoryId, selection.newCategory);
      } else if (!(groups || []).some((group) => string(group.id) === selection.category)) {
        return `${prefix}elija una categoría existente o cree una nueva.`;
      }
    }
    if (options.mode === "replace_selected") {
      const targets = new Map((preview.existingTargets || []).map(target => [string(target.id), target]));
      const selected = new Set();
      for (const [index, selection] of selections.entries()) {
        if (!selection.targetId) continue;
        if (!targets.has(string(selection.targetId))) return `Servicio ${index + 1}: el cuadro existente elegido ya no está disponible.`;
        if (selected.has(string(selection.targetId))) return "Dos cuadros del archivo no pueden sustituir el mismo servicio. Revise sus correspondencias.";
        selected.add(string(selection.targetId));
      }
    }
    return "";
  }

  function createPayload(preview, selections, groups, baseCatalogVersion, options = {}) {
    const error = selectionError(preview, selections, groups, options);
    if (error) throw new Error(error);
    return {
      baseCatalogVersion: string(baseCatalogVersion),
      importToken: string(preview.importToken),
      mode: options.mode,
      services: selections.map((selection, index) => ({
        index,
        name: string(selection.name).trim(),
        ...(options.mode === "once" ? {} : selection.category === NEW_CATEGORY
          ? { groupLabel: string(selection.newCategory).trim() }
          : { groupId: selection.category }),
        ...(options.mode === "replace_selected" && selection.targetId ? { targetId: string(selection.targetId) } : {}),
        ...(options.mode === "replace_selected" && selection.addAsNew === true ? { addAsNew: true } : {})
      }))
    };
  }

  function useOncePayload(preview, selections) {
    const error = selectionError(preview, selections, [], { mode: "once" });
    if (error) throw new Error(error);
    return clone({ source: preview.source || {},
      services: preview.services.map((service, index) => ({ ...service, sourceName: service.name, name: string(selections[index].name).trim() })),
      sourceCells: preview.sourceCells || [], documentLines: preview.documentLines || [], verification: preview.verification });
  }

  function diagnosticMessage(value) { return string(typeof value === "object" && value !== null ? value.message ?? value.reason ?? value.text ?? JSON.stringify(value) : value); }
  function renderDiagnosis(diagnosis, preview, groups, title = "Diagnóstico del archivo", selections = []) {
    if (!diagnosis || !Array.isArray(diagnosis.rows)) return "";
    const names = new Map((groups || []).map(group => [string(group.id), group.label]));
    const labels = { new: "Nuevo", changed: "Con cambios", same: "Idéntico · no se duplica", temporary: "Sólo esta ocasión", ambiguous: "Correspondencia por resolver", blocked: "Requiere otra acción" };
    const summary = diagnosis.summary || {};
    const removedTargets = Array.isArray(diagnosis.removedTargets) ? diagnosis.removedTargets : [];
    const removals = removedTargets.length ? `<section class="equipment-service-import-removals"><h4>Cuadros que se retirarán</h4><ul>${removedTargets.map(target => `<li><strong>${escape(target.name)}</strong>${names.has(string(target.groupId)) ? ` · ${escape(names.get(string(target.groupId)))}` : string(target.groupId) ? ` · ${escape(target.groupId)}` : ""}</li>`).join("")}</ul></section>` : "";
    return `<section class="equipment-service-import-diagnosis" data-import-diagnosis><h3>${escape(title)}</h3>${diagnosis.mode === "once" ? `<p>${diagnosis.rows.length} cuadros para esta ocasión · catálogo permanente sin cambios</p>` : Object.keys(summary).length ? `<p>${escape(summary.added ?? 0)} nuevos · ${escape(summary.updated ?? 0)} por sustituir · ${escape(summary.unchanged ?? 0)} sin cambios · ${escape(summary.removed ?? 0)} por quitar</p>` : ""}<div class="equipment-service-import-table-wrap"><table class="equipment-service-import-table"><thead><tr><th>Cuadro del archivo</th><th>Resultado</th><th>Correspondencia / detalle</th></tr></thead><tbody>${diagnosis.rows.map(row => {
      const service = preview.services?.[row.index], target = (preview.existingTargets || []).find(entry => string(entry.id) === string(row.targetId));
      const targetLabel = target ? `${target.name}${names.has(string(target.groupId)) ? ` · ${names.get(string(target.groupId))}` : ""}` : "";
      return `<tr data-import-diagnosis-status="${escape(row.status)}"><th scope="row">${escape(selections[row.index]?.name || service?.name || `Cuadro ${Number(row.index) + 1}`)}${service?.sourceSheet ? `<small class="equipment-service-import-source-name">${escape(service.sourceSheet)} · cuadro ${Number(service.sourceTableIndex || Number(row.index) + 1)}</small>` : ""}</th><td>${escape(labels[row.status] || row.status || "Por revisar")}</td><td>${targetLabel ? `<strong>${escape(targetLabel)}</strong><br>` : ""}${escape(row.message || "")}</td></tr>`;
    }).join("")}</tbody></table></div>${removals}${(diagnosis.blockers || []).length ? `<div class="equipment-service-import-notice is-error"><strong>Resuelva lo siguiente antes de continuar</strong><ul>${diagnosis.blockers.map(blocker => `<li>${escape(diagnosticMessage(blocker))}</li>`).join("")}</ul></div>` : ""}</section>`;
  }

  function renderModes(selected) {
    return `<fieldset class="equipment-service-import-modes"><legend>¿Qué desea hacer con este archivo?</legend>${Object.entries(MODES).map(([mode, value]) => `<label><input type="radio" name="equipmentImportMode" data-import-mode value="${mode}"${selected === mode ? " checked" : ""}><span><strong>${escape(value.label)}</strong><small>${escape(value.description)}</small></span></label>`).join("")}<p>Las tres primeras opciones actualizan los cuadros permanentes de Tipo de Servicio. Usar esta ocasión carga borradores y conserva el catálogo. Ninguna opción registra movimientos de inventario ni confirma trasiegos.</p></fieldset>`;
  }

  function cellValue(cell) {
    const value = cell?.value !== undefined ? cell.value : cell?.text;
    return typeof value === "object" && value !== null ? JSON.stringify(value) : string(value);
  }

  function cellNote(cell) {
    return typeof cell?.note === "object" && cell.note !== null ? JSON.stringify(cell.note) : string(cell?.note);
  }

  function cellContent(cell) {
    const note = cellNote(cell);
    return [cellValue(cell), note !== "" ? `Nota de celda: ${note}` : ""].filter((part) => part !== "").join("\n");
  }

  function renderCells(cells) {
    if (!Array.isArray(cells) || !cells.length) return "";
    return `<div class="equipment-service-import-table-wrap"><table class="equipment-service-import-table"><thead><tr><th scope="col">Ubicación</th><th scope="col">Contenido</th></tr></thead><tbody>${cells.map((cell) => {
      const location = cell?.ref || [cell?.sheet, cell?.address || [cell?.row, cell?.column].filter((part) => part !== undefined && part !== null).join(":")].filter(Boolean).join(" · ");
      return `<tr><td>${escape(location)}</td><td>${escape(cellContent(cell))}</td></tr>`;
    }).join("")}</tbody></table></div>`;
  }

  function renderSource(preview) {
    const cells = Array.isArray(preview?.sourceCells) ? preview.sourceCells : [];
    const lines = Array.isArray(preview?.documentLines) ? preview.documentLines : [];
    if (!cells.length && !lines.length) return "";
    return `<details class="equipment-service-import-source" id="equipmentServiceImportSource"><summary>Ver todo el contenido del archivo (${cells.length ? `${cells.length} celdas` : `${lines.length} líneas`})</summary>${renderCells(cells)}${lines.length ? `<h4>Texto original del PDF</h4><div class="equipment-service-import-table-wrap"><table class="equipment-service-import-table"><thead><tr><th scope="col">Ubicación</th><th scope="col">Contenido</th></tr></thead><tbody>${lines.map((line) => `<tr><td>${escape(line.ref || `Página ${line.page}, línea ${line.line}`)}</td><td>${escape(line.text !== undefined ? line.text : (line.cells || []).map(cellContent).join(" · "))}</td></tr>`).join("")}</tbody></table></div>` : ""}</details>`;
  }

  function renderNotes(notes) {
    if (!Array.isArray(notes) || !notes.length) return "";
    return notes.map((note) => `<p class="equipment-service-import-notes">${escape(typeof note === "object" && note !== null ? note.text ?? note.description ?? JSON.stringify(note) : note)}</p>`).join("");
  }

  function renderSection(section) {
    const rows = (Array.isArray(section?.rows) && section.rows.length ? section.rows : (section?.items || []).map((item) => ({
      type: "item",
      quantity: Array.isArray(item) ? item[0] : item.quantity,
      description: Array.isArray(item) ? item[1] : item.description,
      cells: []
    }))).filter((row) => row.type !== "reference" && row.referenceOnly !== true);
    return `<section class="equipment-service-import-section"><h4>${escape(section?.title || "Cuadro de equipo")}</h4>${rows.length ? `<div class="equipment-service-import-table-wrap"><table class="equipment-service-import-table"><thead><tr><th scope="col" class="equipment-service-import-quantity">Cantidad</th><th scope="col">Descripción, encabezado u observación</th><th scope="col">Otras celdas</th></tr></thead><tbody>${rows.map((row) => {
      const quantity = row.quantity === undefined || row.quantity === null ? "" : row.quantity;
      const additional = (row.cells || []).map((cell) => {
        const value = cellValue(cell);
        if (value === string(row.description) || quantity !== "" && value === string(quantity)) {
          const note = cellNote(cell);
          return note !== "" ? `${cell.address || cell.ref ? `${cell.address || cell.ref} · ` : ""}Nota de celda: ${note}` : "";
        }
        return cellContent(cell);
      }).filter((part) => part !== "").join("\n");
      return `<tr data-import-row-type="${escape(row.type || "item")}"><td class="equipment-service-import-quantity">${escape(quantity)}</td><td>${escape(row.description)}</td><td>${escape(additional)}</td></tr>`;
    }).join("")}</tbody></table></div>` : ""}${renderNotes(section?.notes)}</section>`;
  }

  function categoryOptions(groups, selected) {
    return `<option value="">Elija una opción</option>${(groups || []).map((group) => `<option value="${escape(group.id)}"${selected === string(group.id) ? " selected" : ""}>${escape(group.label)}</option>`).join("")}<option value="${NEW_CATEGORY}"${selected === NEW_CATEGORY ? " selected" : ""}>Crear nueva categoría</option>`;
  }

  function renderSheetGroups(preview, selections, groups) {
    const sheets = sheetGroupsFor(preview);
    if (!sheets.length) return "";
    return `<section class="equipment-service-import-bulk"><h3>Hojas y cuadros detectados</h3>
      <p>Se revisaron todas las hojas de servicio. Puedes asignar una categoría a todos los cuadros de cada hoja.</p>
      ${sheets.map((sheet, index) => {
        const first = selections[sheet.indices[0]] || {};
        const uniform = sheet.indices.every((i) => selections[i]?.category === first.category && selections[i]?.newCategory === first.newCategory);
        const selected = uniform ? first.category : "";
        return `<section class="equipment-service-import-sheet"><h4>Hoja: ${escape(sheet.name)} · ${sheet.indices.length} ${sheet.indices.length === 1 ? "cuadro" : "cuadros"}</h4>
          <div class="equipment-service-import-fields"><label for="equipmentImportSheetCategory${index}">Dónde guardar estos cuadros<select id="equipmentImportSheetCategory${index}" data-import-sheet-category="${index}">${categoryOptions(groups, selected)}</select></label>
          <label id="equipmentImportSheetNewCategoryLabel${index}" for="equipmentImportSheetNewCategory${index}"${selected !== NEW_CATEGORY ? " hidden" : ""}>Nombre de la categoría nueva<input id="equipmentImportSheetNewCategory${index}" maxlength="160" value="${escape(uniform ? first.newCategory : "")}" /></label></div>
          <button type="button" data-import-apply-sheet="${index}">Aplicar a los ${sheet.indices.length} cuadros de esta hoja</button></section>`;
      }).join("")}</section>`;
  }

  function renderCard(service, selection, index, groups, preview, options = {}) {
    const notes = renderNotes(service.notes);
    const sheet = sourceSheetFor(preview, service);
    const targetField = options.mode === "replace_selected" ? `<label class="equipment-service-import-target" for="equipmentImportServiceTarget${index}">Cuadro existente al que corresponde<select id="equipmentImportServiceTarget${index}" data-import-field="targetId" data-import-index="${index}"><option value="">Usar correspondencia automática solo si es inequívoca</option>${(preview.existingTargets || []).map(target => `<option value="${escape(target.id)}"${string(selection.targetId) === string(target.id) ? " selected" : ""}>${escape(target.name)} · ${escape(groups.find(group => string(group.id) === string(target.groupId))?.label || target.groupId || "Sin categoría")}</option>`).join("")}</select><small>Si hay varias coincidencias, elija el cuadro correcto. No se sustituirá una correspondencia ambigua.</small></label>` : "";
    return `<article class="equipment-service-import-card" data-import-service="${index}"><h3>Servicio ${index + 1}: ${escape(selection.name || service.name)}</h3>${service.nameNeedsReview ? `<p class="equipment-service-import-notice is-warning">${escape(service.nameReviewReason || "No se identificó un nombre propio en este cuadro. Escriba el nombre antes de continuar.")}</p>` : ""}${sheet ? `<p class="equipment-service-import-location">Hoja: ${escape(sheet)}</p>` : ""}<div class="equipment-service-import-fields"><label for="equipmentImportServiceName${index}">Nombre del tipo de servicio<input id="equipmentImportServiceName${index}" type="text" data-import-field="name" data-import-index="${index}" value="${escape(selection.name)}" autocomplete="off" maxlength="240" /></label>${options.mode === "once" ? "" : `<label for="equipmentImportServiceCategory${index}">Dónde guardar este servicio<select id="equipmentImportServiceCategory${index}" data-import-field="category" data-import-index="${index}">${categoryOptions(groups, selection.category)}</select></label><label for="equipmentImportServiceNewCategory${index}" class="equipment-service-import-new-category" data-import-new-category="${index}"${selection.category !== NEW_CATEGORY ? " hidden" : ""}>Nombre de la nueva categoría<input id="equipmentImportServiceNewCategory${index}" type="text" data-import-field="newCategory" data-import-index="${index}" value="${escape(selection.newCategory)}" autocomplete="off" maxlength="160" placeholder="Ej. Servicio especial" /></label>${targetField}`}</div>${(service.mainSections || []).map(renderSection).join("")}${notes}${Array.isArray(service.sourceCells) && service.sourceCells.length ? `<details class="equipment-service-import-source"><summary>Contenido original de este servicio</summary>${renderCells(service.sourceCells)}</details>` : ""}</article>`;
  }

  function renderPreview(preview, selections, groups, options = {}) {
    const source = preview.source || {};
    const services = preview.services || [];
    const count = services.reduce((total, service) => total + (service.mainSections || []).reduce((sum, section) => sum + (section.items || []).length, 0), 0);
    const sourceCount = preview.verification?.sourceCellCount;
    const preservedCount = preview.verification?.representedCellCount;
    const sheetCount = sheetGroupsFor(preview).length;
    const verification = Number.isInteger(sourceCount) && Number.isInteger(preservedCount) ? ` · ${preservedCount} de ${sourceCount} celdas conservadas` : "";
    const warnings = (preview.warnings || []).map((warning) => typeof warning === "object" && warning !== null ? warning.message ?? warning.text ?? JSON.stringify(warning) : warning);
    const blocker = verificationError(preview);
    const bulk = services.length > 1 ? `<section class="equipment-service-import-bulk"><h3>Usar la misma categoría para todos</h3><div class="equipment-service-import-fields"><label for="equipmentImportBulkCategory">Categoría<select id="equipmentImportBulkCategory">${categoryOptions(groups, "")}</select></label><label for="equipmentImportBulkNewCategory" id="equipmentImportBulkNewCategoryLabel" hidden>Nombre de la nueva categoría<input id="equipmentImportBulkNewCategory" type="text" autocomplete="off" maxlength="160" /></label></div><button id="equipmentImportApplyBulkCategory" type="button">Aplicar a todos</button></section>` : "";
    const diagnosis = options.plan || preview.comparison;
    return `<p class="equipment-service-import-summary"><strong>${escape(source.fileName || "Archivo importado")}</strong><br>${sheetCount ? `${sheetCount} ${sheetCount === 1 ? "hoja" : "hojas"} · ` : ""}${services.length} ${services.length === 1 ? "cuadro de servicio" : "cuadros de servicio"} · ${count} ${count === 1 ? "fila de equipo" : "filas de equipo"}${escape(verification)}</p><p class="equipment-service-import-notice">Revise todos los cuadros, elija la acción y pulse Revisar cambios. ${options.mode === "once" ? "Aceptar prepara los cuadros para Usar esta ocasión; no se modificarán los tipos de servicio." : "Aceptar la revisión prepara un borrador; únicamente Guardar cambios actualiza los tipos de servicio."}</p>${blocker ? `<p class="equipment-service-import-notice is-error">${escape(blocker)}</p>` : ""}${warnings.length ? `<div class="equipment-service-import-notice is-warning"><strong>Revise estas observaciones</strong><ul>${warnings.map((warning) => `<li>${escape(warning)}</li>`).join("")}</ul></div>` : ""}${renderDiagnosis(diagnosis, preview, groups, "Diagnóstico del archivo", selections)}${renderModes(options.mode)}${options.mode === "replace_selected" ? '<p><button type="button" id="equipmentImportChooseTargets">Elegir cuadros que se sustituirán</button></p>' : ""}${options.mode === "once" ? "" : bulk + renderSheetGroups(preview, selections, groups)}${services.map((service, index) => renderCard(service, selections[index], index, groups, preview, options)).join("")}${renderSource(preview)}`;
  }

  function init(options = {}) {
    if (typeof document === "undefined") return null;
    const ids = {
      opener: "equipmentImportServiceFileButton", input: "equipmentServiceImportFileInput", dialog: "equipmentServiceImportDialog",
      content: "equipmentServiceImportContent", status: "equipmentServiceImportDialogStatus", pageStatus: "equipmentServiceImportStatus",
      close: "equipmentServiceImportCloseButton", cancel: "equipmentServiceImportCancelButton", choose: "equipmentServiceImportChooseButton", save: "equipmentServiceImportSaveButton", review: "equipmentServiceImportReviewButton",
      confirm: "equipmentServiceImportConfirmDialog", confirmContent: "equipmentServiceImportConfirmContent", confirmStatus: "equipmentServiceImportConfirmStatus",
      confirmClose: "equipmentServiceImportConfirmCloseButton", confirmCancel: "equipmentServiceImportConfirmCancelButton", confirmAccept: "equipmentServiceImportConfirmAcceptButton"
    };
    const elements = Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, document.getElementById(id)]));
    if (Object.values(elements).some((element) => !element)) return null;
    if (elements.opener.dataset.importInitialized === "true") return null;
    elements.opener.dataset.importInitialized = "true";
    elements.exporter = document.getElementById("equipmentExportServicesButton");
    let state = { preview: null, selections: [], mode: "", plan: null, planPayload: null, approvedFingerprint: "", approvedPayload: null,
      oncePayload: null, busy: false, saving: false, confirming: false, committed: false, request: null, requestId: 0, phase: "empty" };
    let mappingDialog = null, mappingSelections = null;
    let exporting = false;
    let opening = false;
    const groups = () => clone(typeof options.groups === "function" ? options.groups() || [] : options.groups || []);
    const baseVersion = () => typeof options.baseVersion === "function" ? options.baseVersion() : options.baseVersion;

    function status(message, error = false) {
      elements.status.textContent = message;
      elements.status.dataset.error = error ? "true" : "false";
    }

    function pageStatus(message, error = false) {
      elements.pageStatus.textContent = message;
      elements.pageStatus.dataset.error = error ? "true" : "false";
    }

    const decisionKey = payload => JSON.stringify(payload);
    function decisionPayload() { return createPayload(state.preview, state.selections, groups(), baseVersion(), state); }
    function approved() {
      try { return !!state.approvedFingerprint && !!state.approvedPayload && state.approvedFingerprint === state.plan?.fingerprint && decisionKey(decisionPayload()) === decisionKey(state.approvedPayload); }
      catch (_) { return false; }
    }

    function updateSave() {
      elements.save.textContent = state.mode === "once" ? "Usar esta ocasión" : "Guardar cambios";
      elements.save.disabled = state.busy || state.saving || state.committed || !approved();
      elements.review.disabled = state.busy || state.saving || state.committed || !!selectionError(state.preview, state.selections, groups(), state);
      elements.choose.disabled = state.saving;
      elements.close.disabled = state.saving;
      elements.cancel.disabled = state.saving;
      elements.content.querySelectorAll("input,select,button").forEach(control => { control.disabled = state.busy || state.saving || state.committed; });
      elements.confirmAccept.disabled = state.busy || state.saving || !state.plan || !!state.plan.blockers?.length;
      if (elements.exporter) elements.exporter.disabled = exporting || opening || state.busy || state.saving;
    }

    function dismissConfirmation() {
      state.confirming = false;
      if (elements.confirm.open) elements.confirm.close();
      elements.confirmContent.innerHTML = ""; elements.confirmStatus.textContent = "";
    }

    function invalidateApproval() {
      dismissConfirmation(); state.oncePayload = null; state.plan = null; state.planPayload = null; state.approvedFingerprint = ""; state.approvedPayload = null;
      state.phase = state.preview ? "review" : "empty";
    }

    function render() {
      if (state.preview) elements.content.innerHTML = renderPreview(state.preview, state.selections, groups(), state);
      updateSave();
    }

    function deletePreview(token) {
      if (token) fetch("/api/cuadros-equipo/importar-archivo/" + encodeURIComponent(token), { method: "DELETE", credentials: "same-origin" }).catch(() => {});
    }

    function close() {
      if (state.saving) return;
      if (state.preview?.importToken && !state.committed) deletePreview(state.preview.importToken);
      state.requestId += 1;
      if (state.request) state.request.abort();
      state.request = null;
      state.busy = false;
      dismissMapping();
      dismissConfirmation();
      if (elements.dialog.open) elements.dialog.close();
      elements.input.value = "";
      state.preview = null;
      state.selections = [];
      state.mode = "";
      invalidateApproval();
      state.committed = false;
      elements.content.innerHTML = "";
      status("");
      updateSave();
      elements.opener.focus();
    }

    function choose() {
      if (state.saving) return;
      close();
      elements.input.click();
    }

    async function importFile(file) {
      if (!file || exporting || state.saving) return;
      if (state.preview?.importToken && !state.committed) deletePreview(state.preview.importToken);
      state.request?.abort(); dismissConfirmation();
      state.requestId += 1;
      const requestId = state.requestId;
      state.preview = null;
      state.selections = [];
      state.mode = "";
      invalidateApproval();
      state.committed = false;
      state.busy = true;
      state.phase = "reading";
      state.request = new AbortController();
      elements.content.innerHTML = `<p class="equipment-service-import-summary"><strong>${escape(file.name)}</strong></p><p class="equipment-service-import-notice" role="status">Leyendo los cuadros y comparando todo el contenido…</p>`;
      status("El archivo se revisa antes de guardar los servicios.");
      updateSave();
      pageStatus("");
      if (!elements.dialog.open) elements.dialog.showModal();
      try {
        if (!/\.(xlsx|pdf)$/i.test(file.name)) throw new Error("Seleccione un archivo Excel .xlsx o PDF. Para archivos .xls, guarde primero una copia .xlsx.");
        if (file.size > MAX_FILE_SIZE) throw new Error("El archivo supera el tamaño máximo de 15 MB.");
        const bytes = await file.arrayBuffer();
        if (requestId !== state.requestId) return;
        const response = await fetch("/api/cuadros-equipo/importar-archivo", {
          method: "POST", credentials: "same-origin", signal: state.request.signal,
          headers: { "Content-Type": /\.pdf$/i.test(file.name) ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "X-File-Name": encodeURIComponent(file.name) },
          body: bytes
        });
        const preview = await response.json().catch(() => ({}));
        if (requestId !== state.requestId) { if (preview.importToken) deletePreview(preview.importToken); return; }
        if (!response.ok) throw new Error(accessError(response, "importar servicios") || preview.error || "No se pudo leer el archivo. Vuelva a intentarlo.");
        state.preview = preview;
        state.selections = draftFor(preview, groups());
        state.phase = "review";
        render();
        status(verificationError(preview) || "Archivo leído. Revise el diagnóstico y elija una de las cuatro acciones.", !!verificationError(preview));
        elements.content.querySelector('[data-import-field="category"]')?.focus();
      } catch (error) {
        if (requestId !== state.requestId || error.name === "AbortError") return;
        state.phase = "error";
        elements.content.innerHTML = `<p class="equipment-service-import-notice is-error">${escape(error.message || "No se pudo leer el archivo.")}</p>`;
        status("Elija otro archivo o vuelva a intentar la importación.", true);
      } finally {
        if (requestId === state.requestId) {
          state.busy = false;
          state.request = null;
          updateSave();
        }
      }
    }

    function updateField(target) {
      if (state.busy || state.saving || state.committed || !state.preview) return;
      const index = Number(target.dataset.importIndex);
      const field = target.dataset.importField;
      if (!Number.isInteger(index) || !state.selections[index] || !["name", "category", "newCategory", "targetId"].includes(field)) return;
      invalidateApproval();
      state.selections[index][field] = target.value;
      if (field === "targetId") state.selections[index].addAsNew = false;
      if (field === "targetId" && target.value) {
        const selectedTarget = (state.preview.existingTargets || []).find(entry => string(entry.id) === target.value);
        if (selectedTarget && groups().some(group => string(group.id) === string(selectedTarget.groupId))) {
          state.selections[index].category = string(selectedTarget.groupId); state.selections[index].newCategory = "";
          render(); document.getElementById(target.id)?.focus();
        }
      }
      if (field === "category") {
        const label = elements.content.querySelector(`[data-import-new-category="${index}"]`); if (label) label.hidden = target.value !== NEW_CATEGORY;
      }
      const error = selectionError(state.preview, state.selections, groups(), state);
      status(error || "Borrador modificado. Pulse Revisar cambios antes de guardar.", !!error);
      updateSave();
    }

    function setMode(mode) {
      if (state.busy || state.saving || state.committed || !state.preview || !Object.hasOwn(MODES, mode)) return;
      invalidateApproval(); state.mode = mode;
      if (mode === "replace_selected") {
        state.selections.forEach((selection, index) => {
          if (selection.targetId || selection.addAsNew) return;
          const sameName = (state.preview.existingTargets || []).filter(target => key(target.name) === key(state.preview.services[index].name) && string(target.groupId) === string(selection.category));
          const diagnosis = state.preview.comparison?.rows?.find(row => row.index === index);
          const target = sameName.length === 1 ? sameName[0] : sameName.length === 0 && diagnosis?.targetId && ["same", "changed"].includes(diagnosis.status)
            && (!Array.isArray(diagnosis.candidates) || diagnosis.candidates.length <= 1)
            ? (state.preview.existingTargets || []).find(entry => string(entry.id) === string(diagnosis.targetId)) : null;
          if (target) {
            selection.targetId = string(target.id);
            if (!selection.category && groups().some(group => string(group.id) === string(target.groupId))) selection.category = string(target.groupId);
          }
        });
      }
      render(); const error = selectionError(state.preview, state.selections, groups(), state);
      status(error || (mode === "once" ? "Se usarán los cuadros sólo en este trabajo. Pulse Revisar cambios; el catálogo no se modificará." : "Acción elegida. Revise las categorías y correspondencias; después pulse Revisar cambios."), !!error);
      if (mode === "replace_selected") showMapping();
    }

    function dismissMapping() {
      mappingSelections = null;
      if (mappingDialog?.open) mappingDialog.close();
    }

    function mappingContent() {
      const targets = state.preview.existingTargets || [], currentGroups = groups();
      const existing = typeof options.existingServices === "function" ? options.existingServices() || {} : options.existingServices || {};
      return state.preview.services.map((service, index) => {
        const chosen = mappingSelections[index], target = targets.find(entry => string(entry.id) === chosen);
        const current = target && existing[target.id];
        return `<article class="equipment-service-import-card" data-import-mapping-card="${index}"><h3>${escape(state.selections[index].name)}</h3><p class="equipment-service-import-location">Archivo nuevo · ${escape(sourceSheetFor(state.preview, service))} · cuadro ${index + 1}</p><div class="equipment-service-import-fields"><label for="equipmentImportMappingTarget${index}">Sustituir este cuadro del programa<select id="equipmentImportMappingTarget${index}" data-import-mapping-target="${index}"><option value="">Elija el cuadro que desea sustituir</option><option value="__new__"${chosen === "__new__" ? " selected" : ""}>No sustituir ninguno · agregar como nuevo</option>${targets.map(entry => `<option value="${escape(entry.id)}"${chosen === string(entry.id) ? " selected" : ""}>${escape(entry.name)} · ${escape(currentGroups.find(group => string(group.id) === string(entry.groupId))?.label || entry.groupId || "Sin categoría")} [${escape(entry.id)}]</option>`).join("")}</select></label></div><div class="equipment-service-import-comparison"><details><summary>Ver cuadro nuevo: ${escape(state.selections[index].name)}</summary>${(service.mainSections || []).map(renderSection).join("")}${renderNotes(service.notes)}</details>${target ? `<details><summary>Ver cuadro que se sustituirá: ${escape(target.name)}</summary><p>${escape(target.name)} · ${escape(currentGroups.find(group => string(group.id) === string(target.groupId))?.label || target.groupId || "Sin categoría")}</p>${current ? (current.mainSections || []).map(renderSection).join("") + renderNotes(current.notes) : "<p>Revise el nombre y la categoría del cuadro elegido. El servidor comprobará su versión antes de guardar.</p>"}</details>` : chosen === "__new__" ? "<p>Este cuadro se agregará; no sustituirá otro.</p>" : "<p>Seleccione un destino para comparar los cuadros.</p>"}</div></article>`;
      }).join("");
    }

    function showMapping() {
      if (!state.preview || state.mode !== "replace_selected" || state.busy || state.saving) return;
      mappingSelections = state.selections.map(selection => selection.addAsNew ? "__new__" : string(selection.targetId));
      if (!mappingDialog) {
        mappingDialog = document.createElement("dialog");
        mappingDialog.id = "equipmentServiceImportMappingDialog";
        mappingDialog.className = "equipment-service-import-dialog equipment-service-import-confirm-dialog";
        mappingDialog.setAttribute("aria-labelledby", "equipmentServiceImportMappingTitle");
        mappingDialog.innerHTML = `<div class="equipment-service-import-shell"><header class="equipment-service-import-header"><div><h2 id="equipmentServiceImportMappingTitle">Elegir cuadros que se sustituirán</h2><p>Compare cada cuadro nuevo y elija exactamente cuál reemplaza. Esta selección prepara el borrador; Guardar cambios es el único paso que actualiza el catálogo.</p></div><button type="button" data-import-mapping-close aria-label="Cerrar selección">×</button></header><div class="equipment-service-import-content" data-import-mapping-content></div><footer class="equipment-service-import-footer"><p data-import-mapping-status role="status"></p><div class="equipment-service-import-footer-actions"><button type="button" data-import-mapping-cancel>Cancelar</button><button type="button" data-import-mapping-accept>Aplicar al borrador</button></div></footer></div>`;
        document.body.append(mappingDialog);
        mappingDialog.addEventListener("cancel", event => { event.preventDefault(); dismissMapping(); });
        mappingDialog.addEventListener("close", () => { if (!mappingDialog.open) mappingSelections = null; });
        mappingDialog.addEventListener("change", event => {
          if (!mappingSelections || event.target.dataset?.importMappingTarget === undefined) return;
          const index = Number(event.target.dataset.importMappingTarget);
          if (!Number.isInteger(index) || index < 0 || index >= mappingSelections.length) return;
          mappingSelections[index] = event.target.value;
          mappingDialog.querySelector("[data-import-mapping-content]").innerHTML = mappingContent();
          mappingDialog.querySelector(`[data-import-mapping-target="${index}"]`)?.focus();
        });
        mappingDialog.addEventListener("click", event => {
          if (event.target.closest("[data-import-mapping-close]") || event.target.closest("[data-import-mapping-cancel]")) { dismissMapping(); return; }
          if (!event.target.closest("[data-import-mapping-accept]") || !mappingSelections) return;
          const selected = new Set(), targets = state.preview.existingTargets || [];
          for (const [index, value] of mappingSelections.entries()) {
            let error = !value ? `Cuadro ${index + 1}: elija qué cuadro sustituir o agregar como nuevo.` : "";
            if (value && value !== "__new__") {
              if (!targets.some(target => string(target.id) === value)) error = `Cuadro ${index + 1}: el destino ya no está disponible.`;
              else if (selected.has(value)) error = "Dos cuadros nuevos no pueden sustituir el mismo cuadro existente.";
              selected.add(value);
            }
            if (error) { mappingDialog.querySelector("[data-import-mapping-status]").textContent = error; return; }
          }
          const chosen = [...mappingSelections];
          invalidateApproval();
          chosen.forEach((value, index) => {
            const target = targets.find(entry => string(entry.id) === value);
            state.selections[index].targetId = target ? string(target.id) : "";
            state.selections[index].addAsNew = value === "__new__";
            if (target && groups().some(group => string(group.id) === string(target.groupId))) {
              state.selections[index].category = string(target.groupId); state.selections[index].newCategory = "";
            }
          });
          dismissMapping(); render(); status("Correspondencias preparadas. Revise los cambios, acepte el borrador y pulse Guardar cambios.");
        });
      }
      mappingDialog.querySelector("[data-import-mapping-content]").innerHTML = mappingContent();
      mappingDialog.querySelector("[data-import-mapping-status]").textContent = "Cancelar o cerrar descarta únicamente esta selección; todavía no se guarda ningún cambio.";
      if (!mappingDialog.open) mappingDialog.showModal();
      mappingDialog.querySelector("[data-import-mapping-cancel]").focus();
    }

    function applyBulkCategory() {
      if (state.busy || state.saving || !state.preview) return;
      const category = document.getElementById("equipmentImportBulkCategory").value;
      const label = document.getElementById("equipmentImportBulkNewCategory").value;
      if (!category || category === NEW_CATEGORY && !label.trim()) {
        status("Elija una categoría; si es nueva, escriba su nombre.", true);
        return;
      }
      invalidateApproval();
      state.selections.forEach((selection) => {
        selection.category = category;
        selection.newCategory = category === NEW_CATEGORY ? label : "";
      });
      render();
      status(selectionError(state.preview, state.selections, groups(), state) || "La categoría se aplicó a todos los servicios.");
      updateSave();
    }

    function applySheetCategory(index) {
      if (state.busy || state.saving || !state.preview) return;
      const sheet = sheetGroupsFor(state.preview)[index];
      if (!sheet) return;
      const category = document.getElementById(`equipmentImportSheetCategory${index}`).value;
      const label = document.getElementById(`equipmentImportSheetNewCategory${index}`).value;
      if (!category || category === NEW_CATEGORY && !label.trim()) {
        status("Elija una categoría para esta hoja; si es nueva, escriba su nombre.", true);
        return;
      }
      invalidateApproval();
      sheet.indices.forEach((serviceIndex) => {
        state.selections[serviceIndex].category = category;
        state.selections[serviceIndex].newCategory = category === NEW_CATEGORY ? label : "";
      });
      render();
      status(selectionError(state.preview, state.selections, groups(), state) || `Categoría aplicada a los ${sheet.indices.length} cuadros de ${sheet.name}.`);
      updateSave();
    }

    function showConfirmation() {
      if (!state.plan || state.plan.blockers.length || !state.planPayload) return;
      state.confirming = true; state.phase = "confirming";
      elements.confirmContent.innerHTML = `<p><strong>${escape(MODES[state.mode].label)}</strong></p><p>Archivo: ${escape(state.preview.source?.fileName || "Archivo importado")}</p>${state.mode === "replace_all" ? '<p class="equipment-service-import-notice is-warning"><strong>Se reemplazará el catálogo completo de tipos de servicio.</strong> Revise los cuadros que se quitarán y los que se incorporarán.</p>' : ""}${renderDiagnosis(state.plan, state.preview, groups(), "Cambios que se prepararán", state.selections)}<p>${state.mode === "once" ? "Aceptar prepara estos cuadros como borradores. Después pulse <strong>Usar esta ocasión</strong> para cargarlos en Revisión y Resumen de Equipo. No se guardarán en el catálogo ni se confirmarán reservas. Revise lugar, fechas y horarios antes de confirmar cada evento." : "Aceptar aprueba este borrador. Los cambios se guardarán únicamente cuando pulse <strong>Guardar cambios</strong>."} Cancelar o cerrar descarta la importación.</p>`;
      elements.confirmStatus.textContent = "";
      if (!elements.confirm.open) elements.confirm.showModal();
      elements.confirmCancel.focus();
    }

    function acceptConfirmation() {
      if (!state.confirming || state.busy || state.saving || !state.plan || state.plan.blockers.length) return;
      try {
        if (decisionKey(decisionPayload()) !== decisionKey(state.planPayload)) throw new Error("El borrador cambió. Vuelva a revisar los cambios antes de aceptar.");
        state.approvedFingerprint = state.plan.fingerprint; state.approvedPayload = clone(state.planPayload);
        dismissConfirmation(); state.phase = "approved"; updateSave();
        status(state.mode === "once" ? "Borrador aceptado. Pulse Usar esta ocasión para cargar los cuadros sin modificar el catálogo." : "Borrador aceptado. Pulse Guardar cambios para actualizar los tipos de servicio."); elements.save.focus();
      } catch (error) { elements.confirmStatus.textContent = error.message; }
    }

    async function review() {
      if (state.busy || state.saving || state.committed || !state.preview) return;
      let body;
      try {
        body = decisionPayload();
      } catch (error) {
        status(error.message, true);
        updateSave();
        return;
      }
      if (state.mode === "once") {
        if (typeof options.onUseOnce !== "function") { status("No está disponible la conexión con los borradores. Recargue la página para usar esta opción.", true); return; }
        invalidateApproval();
        state.oncePayload = useOncePayload(state.preview, state.selections);
        state.plan = { mode: "once", fingerprint: "once:" + decisionKey(body), summary: { added: 0, updated: 0, unchanged: 0, removed: 0 },
          rows: state.preview.services.map((service, index) => ({ index, status: "temporary", message: "Se cargará como borrador. No se agrega ni sustituye ningún tipo de servicio." })), blockers: [] };
        state.planPayload = clone(body); render(); showConfirmation(); updateSave();
        status("Revise y acepte los cuadros para esta ocasión. El catálogo permanente se conserva."); return;
      }
      invalidateApproval(); state.busy = true; state.phase = "planning"; const requestId = ++state.requestId;
      state.request = new AbortController(); updateSave(); status("Comparando la acción elegida con el catálogo actual…");
      try {
        const response = await fetch("/api/cuadros-equipo/importar-servicios/plan", { method: "POST", credentials: "same-origin", signal: state.request.signal,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const plan = await response.json().catch(() => ({})); if (requestId !== state.requestId) return;
        if (!response.ok) throw new Error(accessError(response, "revisar servicios") || plan.error || "No se pudo revisar la importación. Su borrador se conserva.");
        if (plan.mode !== body.mode || typeof plan.fingerprint !== "string" || !plan.fingerprint.trim() || !Array.isArray(plan.rows) || !Array.isArray(plan.blockers)
          || !["added", "updated", "unchanged", "removed"].every(name => Number.isSafeInteger(plan.summary?.[name]) && plan.summary[name] >= 0)) throw new Error("El servidor no devolvió una revisión completa. Vuelva a revisar antes de guardar.");
        const indices = new Set(plan.rows.map(row => row.index));
        if (plan.rows.length !== state.preview.services.length || indices.size !== plan.rows.length || plan.rows.some(row => !Number.isInteger(row.index) || row.index < 0 || row.index >= state.preview.services.length)) throw new Error("La revisión no incluye todos los cuadros del archivo. Vuelva a revisar antes de guardar.");
        if (plan.summary.removed > 0 && (!Array.isArray(plan.removedTargets) || plan.removedTargets.length !== plan.summary.removed
          || new Set(plan.removedTargets.map(target => target.id)).size !== plan.summary.removed || plan.removedTargets.some(target => !string(target.id).trim() || !string(target.name).trim()))) throw new Error("No se pudieron identificar todos los cuadros que se quitarán. Vuelva a revisar antes de guardar.");
        if (decisionKey(decisionPayload()) !== decisionKey(body)) throw new Error("El borrador cambió durante la revisión. Vuelva a revisar los cambios.");
        state.plan = plan; state.planPayload = clone(body); render();
        if (plan.blockers.length) {
          state.phase = "review"; status("Hay correspondencias o cambios pendientes. Revise el diagnóstico y vuelva a revisar los cambios.", true); return;
        }
        showConfirmation(); status("Revise y acepte el borrador. Todavía no se ha guardado ningún cambio.");
      } catch (error) {
        if (requestId !== state.requestId || error.name === "AbortError") return;
        state.phase = "review"; status(error.message || "No se pudieron revisar los cambios.", true);
      } finally {
        if (requestId === state.requestId) { state.busy = false; state.request = null; updateSave(); }
      }
    }

    async function save() {
      if (state.busy || state.saving || state.committed || !state.preview) return;
      if (!approved()) { invalidateApproval(); updateSave(); status("Primero revise los cambios y acepte el borrador. Los servicios aún no se han modificado.", true); return; }
      if (state.mode === "once") {
        state.busy = true; state.saving = true; state.phase = "using"; updateSave(); status("Cargando los cuadros para esta ocasión…");
        try {
          const result = await options.onUseOnce(clone(state.oncePayload));
          if (!result || !Number.isSafeInteger(result.count) || result.count < 1) throw new Error("No se pudo confirmar la carga de los cuadros. Su revisión se conserva para reintentar.");
          state.busy = false; state.saving = false; close();
          pageStatus(`${result.count} ${result.count === 1 ? "cuadro disponible" : "cuadros disponibles"} para esta ocasión. El catálogo permanente no cambió. Revise los datos de cada evento antes de confirmar.`);
        } catch (error) { status(error.message || "No se pudieron cargar los cuadros. Su borrador se conserva para reintentar.", true); }
        finally { state.busy = false; state.saving = false; if (state.preview) state.phase = "approved"; updateSave(); }
        return;
      }
      const body = { ...clone(state.approvedPayload), planFingerprint: state.approvedFingerprint };
      let catalogConfirmed = false;
      state.busy = true; state.saving = true; state.phase = "saving"; updateSave();
      status("Guardando los tipos de servicio…");
      try {
        const response = await fetch("/api/cuadros-equipo/importar-servicios", {
          method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          if ([401, 403, 409, 410].includes(response.status)) invalidateApproval();
          throw new Error(accessError(response, "guardar servicios") || payload.error || "No se pudieron guardar los servicios. Sus opciones siguen disponibles para reintentar.");
        }
        state.committed = true;
        if (!payload.services || typeof payload.services !== "object" || Array.isArray(payload.services)) throw new Error("El servidor no confirmó el catálogo actualizado.");
        catalogConfirmed = true;
        if (typeof options.onSaved === "function") await options.onSaved(payload);
        const count = state.selections.length;
        state.busy = false; state.saving = false;
        close();
        pageStatus(Number.isInteger(payload.updatedCount) && Number.isInteger(payload.addedCount)
          ? `Cambios guardados: ${payload.updatedCount} cuadros sustituidos · ${payload.addedCount} nuevos · ${payload.unchangedCount || 0} sin cambios · ${payload.removedCount || 0} quitados.`
          : `${count === 1 ? "El nuevo tipo de servicio quedó guardado" : `Los ${count} nuevos tipos de servicio quedaron guardados`} y disponible${count === 1 ? "" : "s"} en la lista de servicios.`);
      } catch (error) {
        status(state.committed ? catalogConfirmed ? "Los servicios quedaron guardados. Recargue la página para actualizar la lista."
          : "El servidor recibió el guardado, pero no confirmó el catálogo actualizado. Recargue la página para comprobarlo antes de volver a importar."
          : error.message || "No se pudieron guardar los servicios. Vuelva a intentarlo.", true);
      } finally {
        state.busy = false; state.saving = false;
        if (!state.committed && state.preview) state.phase = approved() ? "approved" : "review";
        updateSave();
      }
    }

    async function exportWorkbook() {
      if (exporting || opening || state.busy) return;
      exporting = true;
      elements.opener.disabled = true;
      updateSave();
      pageStatus("Preparando todos los cuadros de servicio en Excel editable…");
      let objectUrl = "";
      let link;
      try {
        const response = await fetch("/api/cuadros-equipo/exportar-servicios.xlsx", { credentials: "same-origin" });
        const denied = accessError(response, "exportar servicios");
        if (denied) throw new Error(denied);
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          throw new Error(payload.error || "No se pudo preparar el Excel. Vuelva a intentarlo.");
        }
        if (string(response.headers.get("Content-Type")).toLowerCase().split(";")[0].trim() !== XLSX_TYPE) {
          throw new Error("El servidor no devolvió un archivo Excel. Revise su sesión y vuelva a intentarlo.");
        }
        const blob = await response.blob();
        if (!blob.size) throw new Error("El Excel está vacío. Vuelva a intentarlo.");
        objectUrl = URL.createObjectURL(blob);
        link = document.createElement("a");
        link.href = objectUrl;
        link.download = exportFilename(response.headers.get("Content-Disposition"));
        document.body.append(link);
        link.click();
        pageStatus("Excel editable listo. Se inició la descarga de todos los cuadros de servicio actuales.");
      } catch (error) {
        pageStatus(error.message || "No se pudo descargar el Excel. Vuelva a intentarlo.", true);
      } finally {
        if (link) link.remove();
        if (objectUrl) {
          const completedUrl = objectUrl;
          setTimeout(() => URL.revokeObjectURL(completedUrl), 60000);
        }
        exporting = false;
        elements.opener.disabled = false;
        updateSave();
      }
    }

    elements.opener.addEventListener("click", async () => {
      if (exporting || opening || state.busy) return;
      if (typeof options.beforeOpen === "function") {
        opening = true;
        elements.opener.disabled = true;
        updateSave();
        try {
          await options.beforeOpen();
        } catch (error) {
          pageStatus(error.message || "No se pudo cargar la lista de categorías. Vuelva a intentarlo.", true);
          return;
        } finally {
          opening = false;
          elements.opener.disabled = false;
          updateSave();
        }
      }
      elements.input.value = "";
      elements.input.click();
    });
    elements.exporter?.addEventListener("click", exportWorkbook);
    elements.input.addEventListener("change", () => importFile(elements.input.files[0]));
    elements.close.addEventListener("click", close);
    elements.cancel.addEventListener("click", close);
    elements.choose.addEventListener("click", choose);
    elements.review.addEventListener("click", review);
    elements.save.addEventListener("click", save);
    elements.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      close();
    });
    elements.dialog.addEventListener("close", () => { if (!elements.dialog.open && !state.saving && (state.preview || state.busy)) close(); });
    elements.confirmAccept.addEventListener("click", acceptConfirmation);
    elements.confirmClose.addEventListener("click", close);
    elements.confirmCancel.addEventListener("click", close);
    elements.confirm.addEventListener("cancel", event => { event.preventDefault(); close(); });
    elements.confirm.addEventListener("close", () => { if (!elements.confirm.open && state.confirming) close(); });
    elements.content.addEventListener("input", (event) => updateField(event.target));
    elements.content.addEventListener("change", (event) => {
      if (event.target.dataset?.importMode !== undefined) {
        setMode(event.target.value);
      } else if (event.target.id === "equipmentImportBulkCategory") {
        if (state.busy || state.saving) return;
        invalidateApproval(); updateSave();
        document.getElementById("equipmentImportBulkNewCategoryLabel").hidden = event.target.value !== NEW_CATEGORY;
      } else if (event.target.dataset?.importSheetCategory !== undefined) {
        if (state.busy || state.saving) return;
        invalidateApproval(); updateSave();
        const index = Number(event.target.dataset.importSheetCategory);
        const label = document.getElementById(`equipmentImportSheetNewCategoryLabel${index}`);
        if (label) label.hidden = event.target.value !== NEW_CATEGORY;
      } else updateField(event.target);
    });
    elements.content.addEventListener("click", (event) => {
      if (event.target.closest("#equipmentImportApplyBulkCategory")) applyBulkCategory();
      if (event.target.closest("#equipmentImportChooseTargets")) showMapping();
      const sheetButton = event.target.closest("[data-import-apply-sheet]");
      if (sheetButton) applySheetCategory(Number(sheetButton.dataset.importApplySheet));
    });
    updateSave();
    return { openFile: importFile, exportWorkbook, close, getState: () => clone({ preview: state.preview, selections: state.selections, mode: state.mode,
      plan: state.plan, approvedFingerprint: state.approvedFingerprint, busy: state.busy, saving: state.saving, confirming: state.confirming, phase: state.phase, committed: state.committed }) };
  }

  return { init, draftFor, selectionError, createPayload, useOncePayload, renderPreview, sourceSheetFor, sheetGroupsFor, exportFilename, NEW_CATEGORY, MODES };
});
