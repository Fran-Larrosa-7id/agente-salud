/* Portal de Pacientes — pantallas dentro del shell. */
(function () {
  const P = window.P;
  const S = (P.screens = {});
  const A = (P.actions = P.actions || {});
  const IN = (P.inputs = P.inputs || {});
  const CH = (P.changes = P.changes || {});
  const ic = P.icon;

  const pageHead = (title, sub, aside) =>
    '<header class="page-head"><div><h1 class="page-title" tabindex="-1">' + title + '</h1>' +
    (sub ? '<p class="page-sub">' + sub + '</p>' : '') + '</div>' + (aside || '') + '</header>';

  const cardHead = (title, link, id) =>
    '<div class="card-head"><h2 class="card-title"' + (id ? ' id="' + id + '"' : '') + '>' + title + '</h2>' +
    (link ? '<a class="link" href="' + link[1] + '">' + link[0] + ic('arrow-right', 18) + '</a>' : '') + '</div>';

  const option = (value, label, current) => '<option value="' + value + '"' + (String(value) === String(current) ? ' selected' : '') + '>' + label + '</option>';

  /* =====================================================================
     INICIO
     ===================================================================== */
  S.inicio = function (r) {
    // Recién ingresado con Google (?ingreso=1): mostrar con qué cuenta se entró. En ese momento no se suma la invitación de comodidad.
    const justIn = !!(r && r.query.get('ingreso') && P.authMode === 'google' && P.googleUser);
    if (justIn) queueMicrotask(() => history.replaceState(null, '', '#/inicio'));
    const studies = P.studies();
    const sources = Array.from(new Set(studies.map((s) => s.inst))).filter((id) => id !== 'yo');
    const name = P.firstName();
    const where = P.authMode === 'google' ? 'guardados en tu Google Drive' : 'guardados en este navegador';
    const sub = studies.length
      ? '<span class="num">' + P.plural(studies.length, 'estudio', 'estudios') + '</span>' + (sources.length ? ' de ' + P.plural(sources.length, 'institución', 'instituciones') : '') + ', ' + where + '.'
      : 'Acá vas a tener tus estudios de distintas instituciones, juntos y con su origen.';
    const head = '<header class="home-head"><h1 class="page-title" tabindex="-1">' + (name ? 'Hola, ' + P.esc(name) : P.greeting()) + '</h1><p class="page-sub">' + sub + '</p></header>' + (justIn ? whoCard() : comfortCard());

    if (!studies.length) {
      return { title: 'Inicio', html: head + bringPanel(true) +
        '<section class="home-avail" aria-labelledby="h-avail"><h2 class="sec-title" id="h-avail">Instituciones disponibles</h2>' +
        '<ul class="src-rows">' + P.INSTITUTIONS.filter((i) => i.compatible).map((i) =>
          '<li><a class="src-row" href="#/traer?inst=' + i.id + '">' + P.mono(i.id, 'md') + '<span class="src-row-t"><b>' + P.esc(i.name) + '</b><span>' + P.esc(i.kind) + '</span></span>' + ic('chevron-right', 18, 'chev') + '</a></li>').join('') +
        '</ul></section>' };
    }

    const perInst = sources.map((id) => [id, studies.filter((s) => s.inst === id).length]);
    return { title: 'Inicio', html: head +
      '<div class="home-grid"><div class="home-main">' +
      '<section class="home-recent" aria-labelledby="h-recientes"><div class="sec-head"><h2 class="sec-title" id="h-recientes">Últimos estudios</h2>' +
      (studies.length > 4 ? '<a class="link" href="#/estudios">Ver los ' + studies.length + ' estudios' + ic('arrow-right', 18) + '</a>' : '<a class="link" href="#/estudios">Ver en Estudios' + ic('arrow-right', 18) + '</a>') + '</div>' +
      '<ul class="list study-list">' + studies.slice(0, 4).map(P.studyRow).join('') + '</ul></section>' +
      (perInst.length ? '<section class="home-sources" aria-labelledby="h-src"><h2 class="sec-title" id="h-src">Tus instituciones</h2><ul class="src-rows">' +
        perInst.map((x) => { const i = P.inst(x[0]); return '<li><a class="src-row" href="#/estudios" data-action="est-inst-go" data-id="' + i.id + '">' + P.mono(i.id, 'md') + '<span class="src-row-t"><b>' + P.esc(i.name) + '</b><span>' + P.esc(i.kind) + '</span></span><span class="src-row-n num">' + P.plural(x[1], 'estudio', 'estudios') + '</span></a></li>'; }).join('') +
        '</ul></section>' : '') +
      '</div><aside class="home-side">' + bringPanel(false) + '</aside></div>' };
  };
  /* Después de ingresar con Google: confirma la cuenta. Protege a quien comparte la computadora con otra sesión de Google abierta. */
  function whoCard() {
    const name = P.userName() || String(P.googleUser.displayName || '').trim(), mail = P.googleUser.email || '';
    return '<section class="who" role="status" aria-labelledby="h-who">' + ic('user', 22) + '<div class="who-t"><h2 class="sec-title" id="h-who">Entraste como ' + P.esc(name || mail) + '</h2>' +
      (name && mail ? '<p class="muted">' + P.esc(mail) + '</p>' : '') + '</div>' +
      '<div class="who-a"><button type="button" class="btn btn-secondary btn-sm" data-action="who-ok">Sí, soy yo</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="switch-account">No soy yo, cambiar de cuenta</button></div></section>';
  }
  A['who-ok'] = () => {
    const card = document.querySelector('.who'); if (card) card.remove();
    const h = document.querySelector('#view h1'); if (h) h.focus({ preventScroll: true });
  };
  /* Primera visita: invitación a elegir el tamaño de letra, sin etiquetar a nadie por su edad.
     Desaparece al elegir un tamaño o al tocar «Así está bien»; después vive en Mi cuenta. */
  function comfortCard() {
    if (P.db.comfortAsked) return '';
    return '<section class="comfort" aria-labelledby="h-comfort"><div class="comfort-t"><h2 class="sec-title" id="h-comfort">¿Cómo leés más cómodo?</h2>' +
      '<p class="muted">Elegí el tamaño de la letra. Podés cambiarlo cuando quieras en <a href="#/perfil">Mi cuenta</a>.</p></div>' +
      '<div class="comfort-a">' + comfortSeg(COMFORT[0]) + '<button type="button" class="btn btn-ghost btn-sm" data-action="comfort-close">Así está bien</button></div></section>';
  }
  /* Bloque «Traer mis estudios» con la ilustración animada. */
  function bringPanel(first) {
    return (
      '<section class="bring' + (first ? ' bring-first' : '') + '" aria-labelledby="bring-t">' +
      '<div class="bring-art" data-art>' + P.art.gather() + '</div>' +
      '<div class="bring-copy"><h2 class="bring-title" id="bring-t">' + (first ? 'Traé tus primeros estudios' : 'Traé estudios de otra institución') + '</h2>' +
      '<p class="bring-text">Elegís la institución, ingresás en su sitio y guardamos los originales en tu cuenta. Sin descargar ni subir archivos.</p>' +
      '<a class="btn btn-accent' + (first ? ' btn-lg' : '') + '" href="#/traer">' + ic('import', 20) + 'Traer mis estudios</a>' +
      '<p class="bring-note">' + ic('lock', 16) + 'Nunca guardamos tu contraseña de otras instituciones.</p></div></section>'
    );
  }
  A['est-inst-go'] = (el, e) => { e.preventDefault(); Object.assign(est, { q: '', type: 'todos', year: 'todos', inst: el.dataset.id, sort: 'desc' }); location.hash = '#/estudios'; };

  /* =====================================================================
     MI SALUD
     ===================================================================== */
  const SALUD_TABS = [
    ['resumen', 'Resumen'],
    ['antecedentes', 'Enfermedades y cirugías'],
    ['alergias', 'Alergias'],
    ['medicacion', 'Medicación'],
    ['vacunas', 'Vacunas'],
  ];

  S.salud = function (r) {
    const tab = SALUD_TABS.some((t) => t[0] === r.parts[1]) ? r.parts[1] : 'resumen';
    const counts = { antecedentes: P.db.conditions.length, alergias: P.db.allergies.length, medicacion: P.activeMeds().length, vacunas: P.db.vaccines.length };
    const tabs =
      '<div class="tabs" role="tablist" aria-label="Categorías de Mi salud">' +
      SALUD_TABS.map((t) =>
        '<a class="tab" role="tab" href="#/salud/' + t[0] + '" aria-selected="' + (t[0] === tab) + '"' + (t[0] === tab ? ' aria-current="page"' : '') + '>' + t[1] +
        (counts[t[0]] ? ' <span class="tab-count num">' + counts[t[0]] + '</span>' : '') + '</a>'
      ).join('') + '</div>';

    if (!counts.antecedentes && !counts.alergias && !P.db.meds.length && !counts.vacunas) {
      return { title: 'Mi salud', html: pageHead('Mi salud', 'Tus alergias, medicación, vacunas, enfermedades y cirugías previas, con el origen de cada dato.') +
        P.empty({ icon: 'heart', title: 'Tu ficha de salud todavía está vacía', text: 'Acá se van a juntar tus alergias, medicación, vacunas, enfermedades y cirugías previas. Por ahora, las instituciones que conectaste envían estudios, no estos datos.', action: '<a class="btn btn-secondary" href="#/estudios">' + ic('flask', 20) + 'Ver mis estudios</a>' }) };
    }
    const body = { resumen: saludResumen, antecedentes: saludAntecedentes, alergias: saludAlergias, medicacion: saludMedicacion, vacunas: saludVacunas }[tab]();
    const title = tab === 'resumen' ? 'Mi salud' : SALUD_TABS.find((t) => t[0] === tab)[1] + ' · Mi salud';
    return {
      title,
      html: pageHead('Mi salud', 'Tu información médica organizada, con el origen de cada dato.') + tabs + '<div class="tab-panel" role="tabpanel">' + body + '</div>',
    };
  };

  function saludResumen() {
    // Origen: solo quienes aportaron datos de salud (los estudios no cuentan acá).
    const healthData = [].concat(P.db.allergies, P.db.conditions, P.db.meds, P.db.vaccines);
    const sources = Array.from(new Set(healthData.map((x) => x.inst).filter((id) => id && id !== 'yo')));
    const declared = healthData.some((x) => x.inst === 'yo');
    const rows = [
      ['alergias', 'alert', 'Alergias', P.db.allergies, (a) => a.name, 'Todavía no hay alergias registradas.', 'registrada', 'registradas'],
      ['antecedentes', 'clipboard', 'Enfermedades y cirugías previas', P.db.conditions, (c) => c.name, 'Todavía no hay enfermedades ni cirugías registradas.', 'registrada', 'registradas'],
      ['medicacion', 'pill', 'Medicación actual', P.activeMeds(), (m) => m.name + ' ' + m.dose, 'No hay medicación activa registrada.', 'activa', 'activas'],
      ['vacunas', 'syringe', 'Vacunas', P.db.vaccines, (v) => v.name, 'Todavía no hay vacunas registradas.', 'aplicada', 'aplicadas'],
    ];
    return (
      '<div class="salud-grid">' +
      '<ul class="list hrows" aria-label="Resumen de tu salud">' + rows.map((x) => {
        const list = x[3];
        const peek = list.slice(0, 3).map((it) => P.esc(x[4](it))).join(', ') + (list.length > 3 ? ' y ' + (list.length - 3) + ' más' : '');
        return '<li><a class="hrow' + (list.length ? '' : ' is-empty') + '" href="#/salud/' + x[0] + '">' +
          '<span class="ty ty-' + x[0] + '" aria-hidden="true">' + ic(x[1], 20) + '</span>' +
          '<span class="hrow-main"><span class="hrow-t">' + x[2] + '</span><span class="hrow-s">' + (list.length ? peek : x[5]) + '</span></span>' +
          (list.length ? '<span class="hrow-n"><span class="num">' + list.length + '</span> ' + (list.length === 1 ? x[6] : x[7]) + '</span>' : '') +
          ic('chevron-right', 20, 'chev') + '</a></li>';
      }).join('') + '</ul>' +
      '<aside class="salud-aside">' +
      '<section class="panel"><h2 class="sec-title">¿De dónde viene esta información?</h2>' +
      '<p class="muted mt-2">Cada dato muestra la institución que lo registró. Así sabés siempre a quién consultar.</p>' +
      '<ul class="source-list">' + sources.map((id) => {
        const i = P.inst(id);
        return '<li>' + P.mono(id, 'md') + '<span><b>' + P.esc(i.name) + '</b><span>' + P.esc(i.kind) + '</span></span></li>';
      }).join('') +
      (declared ? '<li>' + P.mono('yo', 'md') + '<span><b>Declarado por vos</b><span>Datos que informaste vos</span></span></li>' : '') + '</ul>' +
      '</section>' +
      '<p class="side-note">' + ic('info', 18) + '<span>El portal organiza tu información pero no reemplaza la consulta.' + (sources.length ? ' Si un dato que registró una institución está mal, avisale a esa institución.' : '') + '</span></p>' +
      '</aside></div>'
    );
  }

  const noData = (icon, title, text) => P.empty({ icon, title, text });

  function saludAntecedentes() {
    if (!P.db.conditions.length) return noData('clipboard', 'No hay enfermedades ni cirugías registradas', 'Cuando una institución registre una enfermedad, una cirugía o una enfermedad de tu familia, la vas a ver acá con su origen.');
    return (
      '<p class="panel-intro">Enfermedades, cirugías y enfermedades de tu familia registradas por tus instituciones o informados por vos.</p>' +
      '<ul class="info-list">' + P.db.conditions.map((c) => {
        const related = c.related.map((id) => P.study(id)).filter(Boolean);
        return (
          '<li class="info-item"><span class="ty ty-antecedentes" aria-hidden="true">' + ic('clipboard', 20) + '</span><div class="info-main">' +
          '<div class="info-top"><h2 class="info-name">' + P.esc(c.name) + '</h2>' + P.badge('neutral', c.category) + '</div>' +
          '<dl class="facts">' + (c.since ? '<div><dt>Diagnosticado</dt><dd class="num">' + c.since + '</dd></div>' : '') +
          '<div><dt>Observaciones</dt><dd>' + P.esc(c.note) + '</dd></div></dl>' +
          (related.length ? '<p class="related">Documentación asociada: ' + related.map((s) => '<a class="link" href="#/estudios/' + s.id + '">' + ic('file', 16) + P.esc(P.studyName(s)) + ', <span class="num">' + P.fmt(s.date) + '</span></a>').join('') + '</p>' : '') +
          P.prov(c.inst, c.date) +
          '</div></li>'
        );
      }).join('') + '</ul>'
    );
  }

  function saludAlergias() {
    if (!P.db.allergies.length) return noData('alert', 'No hay alergias registradas', 'Si tenés alguna alergia, contásela a tu profesional de salud para que quede registrada.');
    return (
      '<div class="callout callout-warm">' + ic('info', 20) + '<p>Mostrá esta información a cualquier profesional que te atienda, sobre todo antes de recibir un medicamento nuevo.</p></div>' +
      '<ul class="info-list">' + P.db.allergies.map((a) =>
        '<li class="info-item info-allergy"><span class="ty ty-alergias" aria-hidden="true">' + ic('alert', 20) + '</span><div class="info-main">' +
        '<div class="info-top"><h2 class="info-name">' + P.esc(a.name) + '</h2>' + P.badge('warning', 'Alergia', 'alert') + '</div>' +
        '<dl class="facts"><div><dt>Tipo</dt><dd>' + P.esc(a.type) + '</dd></div><div><dt>Reacción registrada</dt><dd>' + P.esc(a.reaction) + '</dd></div></dl>' +
        P.prov(a.inst, a.date) + '</div></li>'
      ).join('') + '</ul>' +
      '<p class="muted mt-4">¿Falta alguna alergia? Contásela a tu profesional de salud para que quede registrada.</p>'
    );
  }

  function saludMedicacion() {
    const act = P.activeMeds(), past = P.pastMeds();
    if (!act.length && !past.length) return noData('pill', 'No hay medicación registrada', 'Las indicaciones que registren tus instituciones van a aparecer acá, con quién las indicó y desde cuándo.');
    return (
      '<section aria-labelledby="h-med-act"><h2 class="section-h" id="h-med-act">Medicación actual <span class="num">' + act.length + '</span></h2>' +
      (act.length ? '<ul class="info-list">' + act.map((m) => P.medRow(m)).join('') + '</ul>' : '<p class="muted">No hay medicación activa registrada.</p>') + '</section>' +
      (past.length ? '<section aria-labelledby="h-med-past" class="mt-8"><h2 class="section-h" id="h-med-past">Medicación anterior <span class="num">' + past.length + '</span></h2>' +
      '<ul class="info-list info-list-quiet">' + past.map((m) => P.medRow(m)).join('') + '</ul></section>' : '') +
      '<p class="muted mt-4">No cambies ni suspendas una medicación sin hablar antes con tu profesional de salud.</p>'
    );
  }

  function saludVacunas() {
    if (!P.db.vaccines.length) return noData('syringe', 'No hay vacunas registradas', 'Cuando una institución registre una vacuna aplicada, la vas a ver acá con la dosis y la fecha.');
    return (
      '<ul class="info-list">' + P.db.vaccines.map((v) =>
        '<li class="info-item"><span class="ty ty-vacunas" aria-hidden="true">' + ic('syringe', 20) + '</span><div class="info-main">' +
        '<div class="info-top"><h2 class="info-name">' + P.esc(v.name) + '</h2>' + P.badge('success', 'Aplicada', 'check') + '</div>' +
        '<dl class="facts"><div><dt>Dosis</dt><dd>' + P.esc(v.dose) + '</dd></div><div><dt>Fecha</dt><dd class="num">' + P.fmt(v.date) + '</dd></div></dl>' +
        P.prov(v.inst, v.date) + '</div></li>'
      ).join('') + '</ul>'
    );
  }

  /* =====================================================================
     ESTUDIOS
     ===================================================================== */
  const est = (P.ui.est = P.ui.est || { q: '', type: 'todos', year: 'todos', inst: 'todas', sort: 'desc' });

  function filterStudies() {
    const q = P.fold(est.q.trim());
    let list = P.studies().filter((s) =>
      (est.type === 'todos' || s.type === est.type) &&
      (est.year === 'todos' || (s.date || '').slice(0, 4) === est.year) &&
      (est.inst === 'todas' || s.inst === est.inst) &&
      (!q || P.fold(s.name + ' ' + P.studyName(s) + ' ' + P.inst(s.inst).name).includes(q))
    );
    if (est.sort === 'asc') list = list.reverse();
    if (est.sort === 'az') list = list.sort((a, b) => P.studyName(a).localeCompare(P.studyName(b), 'es'));
    return list;
  }

  function studiesResults() {
    const all = P.studies();
    if (!all.length) {
      return P.empty({
        icon: 'flask',
        title: 'Todavía no tenés estudios guardados',
        text: 'Podés traerlos desde una institución compatible, sin descargar ni subir archivos.',
        action: '<a class="btn btn-accent btn-lg" href="#/traer">' + ic('import', 20) + 'Traer mis primeros estudios</a>',
      });
    }
    const list = filterStudies();
    if (!list.length) {
      return P.empty({
        icon: 'search',
        title: 'No encontramos estudios con esos filtros',
        text: est.q ? 'Probá con otra palabra o revisá cómo está escrito «' + P.esc(est.q) + '».' : 'Probá cambiando el año, el tipo o la institución.',
        action: '<button class="btn btn-secondary" type="button" data-action="est-clear">' + ic('rotate-ccw', 18) + 'Limpiar filtros</button>',
      });
    }
    let html = '<p class="result-count" role="status">' + P.plural(list.length, 'estudio', 'estudios') + '</p>';
    if (est.sort === 'az') return html + '<ul class="list study-list">' + list.map(P.studyRow).join('') + '</ul>';
    const groups = [];
    list.forEach((s) => {
      const y = (s.date || '').slice(0, 4) || 'sin-fecha';
      let g = groups.find((x) => x.y === y);
      if (!g) groups.push((g = { y, items: [] }));
      g.items.push(s);
    });
    return html + groups.map((g) =>
      '<section class="year-group" aria-labelledby="y-' + g.y + '"><h2 class="group-h" id="y-' + g.y + '"><span class="num">' + (g.y === 'sin-fecha' ? 'Sin fecha' : g.y) + '</span><span>' + P.plural(g.items.length, 'estudio', 'estudios') + '</span></h2>' +
      '<ul class="list study-list">' + g.items.map(P.studyRow).join('') + '</ul></section>'
    ).join('');
  }

  const availabilityLabel = s => s.unavailableReason === 'trashed' ? 'En la papelera de Drive' : 'No disponible en Drive';
  const availabilityHelp = s => s.unavailableReason === 'trashed'
    ? 'El archivo está en la papelera de Google Drive. Si lo restaurás desde Drive, podés comprobar su disponibilidad para volver a verlo en tu biblioteca.'
    : 'El Portal no puede acceder al archivo original en Google Drive. Si vuelve a estar accesible, podés comprobar su disponibilidad para volver a verlo en tu biblioteca.';
  const canSearchInstitution = s => P.inst(s.inst).compatible && P.inst(s.inst).live === s.provider;
  const institutionSearch = s => canSearchInstitution(s) ? '<a class="btn btn-secondary btn-sm" href="#/traer?inst=' + P.esc(s.inst) + '&amp;buscar=estudio">Volver a buscar en la institución</a>' : '';
  const driveTrashLink = s => s.unavailableReason === 'trashed' ? '<a class="link" href="https://drive.google.com/drive/trash" target="_blank" rel="noopener noreferrer">Abrir papelera de Google Drive</a>' : '';

  function archivedStudies() {
    const section = (id, title, list, intro, tools, row) => !list.length ? '' :
      '<details id="' + id + '" class="disclosure study-archive"><summary><span class="disc-t">' + title + ' <span class="num disc-n">' + list.length + '</span></span>' + ic('chevron-down', 20, 'disc-chev') + '</summary>' +
      '<div class="arch-intro"><p>' + intro + '</p>' + tools + '</div><ul class="study-list">' + list.map(row).join('') + '</ul></details>';
    const description = s => '<div class="arch-study">' + P.typeTile(s.type) +
      '<div class="arch-t"><a class="link" href="#/estudios/' + P.esc(s.id) + '">' + P.esc(P.studyName(s)) + '</a>' +
      '<p class="muted">' + P.esc(P.inst(s.inst).name) + ' · <span class="num">' + P.esc(s.date ? P.fmt(s.date) : 'Sin fecha') + '</span></p></div></div>';
    const visibility = (s, hidden, style) => '<button type="button" class="' + style + '" data-action="cloud-visibility" data-id="' + P.esc(s.file.catalogId) + '" data-hidden="' + hidden + '">' + (hidden ? 'Ocultar de mi biblioteca' : 'Volver a mostrar') + '</button>';
    return section('hidden-studies', 'Estudios ocultos', P.hiddenStudies(), 'Podés volver a mostrar estos estudios desde acá.', '', s => '<li>' + description(s) + visibility(s, false, 'btn btn-secondary btn-sm') + '</li>');
  }
  A['availability-help'] = button => {
    const study = P.study(button.dataset.study);
    if (!study || study.remoteStatus !== 'remote_missing') return;
    P.overlay({ kind: 'modal', size: 'sm', title: '¿Por qué no está disponible?', body: '<p class="ov-text">' + availabilityHelp(study) + '</p>' });
  };
  document.addEventListener('click', event => {
    if (event.target.closest('.ov')) return;
    document.querySelectorAll('.arch-options[open]').forEach(menu => { if (!menu.contains(event.target)) menu.open = false; });
  });
  document.addEventListener('keydown', event => {
    const menu = event.target.closest('.arch-options[open]');
    if (event.key !== 'Escape' || !menu || document.querySelector('.ov.is-open')) return;
    event.preventDefault();
    menu.open = false;
    menu.querySelector('summary').focus();
  });
  S.estudios = function () {
    const all = P.studies();
    const years = Array.from(new Set(all.map((s) => (s.date || '').slice(0, 4)).filter(Boolean))).sort().reverse();
    const insts = Array.from(new Set(all.map((s) => s.inst)));
    const count = (t) => all.filter((s) => t === 'todos' || s.type === t).length;
    // Solo tipos con estudios; con un único tipo, los chips no aportan nada.
    const present = [['laboratorio', 'Laboratorio'], ['imagenes', 'Imágenes'], ['otros', 'Otros']].filter((t) => count(t[0]));
    const types = present.length > 1 ? [['todos', 'Todos']].concat(present) : [];
    if (!types.some((t) => t[0] === est.type)) est.type = 'todos';
    // Año, institución y orden recién sirven con muchos estudios; con pocos alcanza el buscador.
    const many = all.length >= 20;
    if (!many) Object.assign(est, { year: 'todos', inst: est.inst === 'todas' || insts.includes(est.inst) ? est.inst : 'todas', sort: 'desc' });
    const ji = P.ui.justImported;
    const importedLabels = ji?.ids.some(id => all.some(study => study.id === id && study.isNew));

    const html =
      pageHead('Estudios', 'Resultados e informes de todas tus instituciones, en un solo lugar.',
        '<a class="btn btn-accent btn-lg head-cta" href="#/traer">' + ic('import', 20) + 'Traer mis estudios</a>') +
      (ji?.ids.length ? '<div class="notice" role="status">' + P.mono(ji.inst, 'md') + '<p><b>Trajiste ' + P.plural(ji.ids.length, 'estudio', 'estudios') + ' de ' + P.inst(ji.inst).name + '.</b>' +
        (importedLabels ? ' Buscá la etiqueta «Nuevo» en los estudios que todavía no abriste.' : '') + '</p>' +
        '<button class="icon-btn" type="button" data-action="dismiss-import" aria-label="Cerrar aviso">' + ic('x', 20) + '</button></div>' : '') +
      (all.length
        ? '<div class="toolbar">' +
          '<label class="search"><span class="sr-only">Buscar estudios</span>' + ic('search', 20) +
          '<input type="search" id="est-q" data-input="est-q" value="' + P.esc(est.q) + '" placeholder="Buscar por nombre o institución" autocomplete="off"></label>' +
          (!many && est.inst !== 'todas' ? '<button type="button" class="chip chip-filter" data-action="est-inst-clear" aria-label="Quitar filtro: ' + P.esc(P.inst(est.inst).name) + '">' + P.esc(P.inst(est.inst).name) + ic('x', 16) + '</button>' : '') +
          (many ? '<div class="selects">' +
          '<label class="select"><span class="select-l">Año</span><select data-change="est-year">' + option('todos', 'Todos', est.year) + years.map((y) => option(y, y, est.year)).join('') + '</select></label>' +
          '<label class="select"><span class="select-l">Institución</span><select data-change="est-inst">' + option('todas', 'Todas', est.inst) + insts.map((i) => option(i, P.inst(i).name, est.inst)).join('') + '</select></label>' +
          '<label class="select"><span class="select-l">Orden</span><select data-change="est-sort">' + option('desc', 'Más recientes', est.sort) + option('asc', 'Más antiguos', est.sort) + option('az', 'Nombre (A–Z)', est.sort) + '</select></label>' +
          '</div>' : '') + '</div>' +
          (types.length ? '<div class="chips" role="group" aria-label="Tipo de estudio">' + types.map((t) =>
            '<button type="button" class="chip" data-action="est-type" data-value="' + t[0] + '" aria-pressed="' + (est.type === t[0]) + '">' + t[1] + ' <span class="chip-count num">' + count(t[0]) + '</span></button>'
          ).join('') + '</div>' : '')
        : '') +
      '<div id="est-results">' + studiesResults() + '</div>' + archivedStudies();
    return { title: 'Estudios', html, skeleton: 'list' };
  };

  const refreshStudies = () => { const el = document.getElementById('est-results'); if (el) el.innerHTML = studiesResults(); };
  IN['est-q'] = (el) => { est.q = el.value; refreshStudies(); };
  CH['est-year'] = (el) => { est.year = el.value; refreshStudies(); };
  CH['est-inst'] = (el) => { est.inst = el.value; refreshStudies(); };
  CH['est-sort'] = (el) => { est.sort = el.value; refreshStudies(); };
  A['est-type'] = (el) => {
    est.type = el.dataset.value;
    document.querySelectorAll('[data-action="est-type"]').forEach((b) => b.setAttribute('aria-pressed', b === el));
    refreshStudies();
  };
  A['est-inst-clear'] = () => { est.inst = 'todas'; P.rerender(); };
  A['est-clear'] = () => { Object.assign(est, { q: '', type: 'todos', year: 'todos', inst: 'todas', sort: 'desc' }); P.rerender(); };
  A['dismiss-import'] = (el) => { P.ui.justImported = null; const n = el.closest('.notice'); n.classList.add('is-out'); setTimeout(() => n.remove(), 200); };

  /* =====================================================================
     DETALLE DE ESTUDIO
     ===================================================================== */
  /* Qué es el estudio y qué puede hacer la persona ahora, en palabras simples. No interpreta resultados. */
  const WHAT_IS = {
    laboratorio: 'Un análisis de laboratorio mide valores de una muestra, por ejemplo de sangre u orina. El informe muestra cada valor junto al rango de referencia que usa ese laboratorio.',
    imagenes: 'Un estudio de imágenes, como una radiografía, una ecografía o una tomografía, trae las imágenes y un informe escrito por el profesional que las revisó.',
    otros: 'Este estudio trae el informe de la institución que lo realizó.',
  };
  function explainStudy(s, available, isDicomZip) {
    const steps = available
      ? [isDicomZip ? 'Descargalo para llevarlo a tu consulta o dárselo a tu médico.' : 'Abrilo con «Ver documento» y leelo con calma. Podés agrandarlo con los dedos.',
         'Para mostrárselo a tu médico, abrilo desde el celular en la consulta o tocá «Compartir».',
         s.type === 'laboratorio' ? 'Un valor fuera del rango de referencia no siempre indica un problema. Tu médico lo lee junto con tu historia.' : 'Si algo del informe te preocupa, consultalo con el profesional que pidió el estudio.']
      : ['No tenés que hacer nada. Cuando ' + P.esc(P.inst(s.inst).name) + ' termine, el resultado aparece acá.'];
    return '<section class="card explain" aria-labelledby="h-que">' + cardHead('Qué es este estudio', null, 'h-que') +
      '<p>' + (WHAT_IS[s.type] || WHAT_IS.otros) + '</p>' +
      '<h3 class="explain-h">Qué podés hacer ahora</h3><ol class="explain-steps">' + steps.map(t => '<li>' + t + '</li>').join('') + '</ol>' +
      P.helpLine() + '</section>';
  }
  S.estudio = function (r) {
    const s = P.study(r.parts[1]);
    if (!s) {
      return {
        title: 'Estudio no encontrado',
        html: '<nav class="crumbs" aria-label="Ruta"><a href="#/estudios">Estudios</a></nav>' +
          P.empty({ icon: 'search', title: 'No encontramos este estudio', text: 'Puede que el enlace sea incorrecto o que el estudio ya no esté en tu historial.', action: '<a class="btn btn-primary" href="#/estudios">Volver a Estudios</a>' }),
      };
    }
    if (s.isNew) { s.isNew = false; P.save(); }
    const t = P.TYPES[s.type];
    const inst = P.inst(s.inst);
    const available = s.status === 'disponible';
    const doc = P.doc('doc-' + s.id);
    const isDicomZip = !!(s.file && s.file.kind === 'DICOM_ZIP');
    const shares = P.db.shares.filter((x) => x.studyId === s.id && P.shareStatus(x) === 'activo');

    let main = '';
    const driveManage = s.file?.storageBackend === 'google_drive'
      ? '<div class="manage"><p class="manage-t">' + ic('cloud', 18) + '<span>Biblioteca y Drive</span></p><div class="btn-row">' +
        '<button class="btn btn-secondary btn-sm" data-action="cloud-visibility" data-id="' + P.esc(s.file.catalogId) + '" data-hidden="' + !s.hidden + '">' + ic(s.hidden ? 'eye' : 'eye-off', 18) + (s.hidden ? 'Volver a mostrar en mi biblioteca' : 'Ocultar de mi biblioteca') + '</button>' +
        (s.remoteStatus !== 'remote_missing' && available ? '<button class="btn btn-danger-ghost btn-sm" data-action="cloud-trash" data-id="' + P.esc(s.file.catalogId) + '">Enviar a la papelera de Drive</button>' : '') +
        '</div><p class="muted">Ocultar se sincroniza con tu cuenta y no elimina el archivo de Drive.</p></div>'
      : '';
    if (s.remoteStatus === 'remote_missing') {
      main += '<section class="card card-pending"><h2 class="card-title">' + availabilityLabel(s) + '</h2><p>' + availabilityHelp(s) + '</p><div class="btn-row mt-4">' + institutionSearch(s) + driveTrashLink(s) + '</div></section>';
    } else if (!available) {
      main += '<section class="card card-pending"><div class="pending-row">' + ic('clock', 24) + '<div><h2 class="card-title">El resultado todavía no está listo</h2>' +
        '<p>' + inst.name + ' está procesando este estudio. Cuando esté disponible lo vas a ver acá.</p>' +
        '<p class="muted mt-2">Fecha estimada: <b class="num">' + P.fmt(s.expected) + '</b></p></div></div></section>';
    } else if (s.file && s.file.storageBackend === 'google_drive') {
      main += '<section class="card"><h2 class="card-title">Original guardado en tu Google Drive</h2><p>' + (isDicomZip ? 'ZIP DICOM original. Este Portal no tiene visor DICOM.' : 'PDF original, sin interpretaciones ni conversiones.') + '</p><div class="btn-row mt-4"><button class="btn btn-primary" data-action="doc-view" data-id="doc-' + s.id + '">' + ic(isDicomZip ? 'external' : 'eye', 18) + (isDicomZip ? 'Abrir en Drive' : 'Ver PDF en el Portal') + '</button></div>' +
        '<p class="file-meta">' + ic('file', 18) + '<span>' + P.fileMeta(s) + '</span></p>' +
        '<p class="disclaimer">' + ic('info', 18) + '<span>Si tenés dudas sobre los resultados, consultá con tu profesional de salud.</span></p></section>';
    } else if (s.file) {
      main += '<section class="card" aria-labelledby="h-orig">' + cardHead(isDicomZip ? 'Estudio de imágenes' : 'Documento original', null, 'h-orig') +
        (isDicomZip
          ? '<p>Archivo original DICOM en formato ZIP' + (s.size ? ' · ' + P.esc(s.size) : '') + '. Este estudio contiene imágenes médicas; el Portal todavía no tiene visor DICOM.</p>' +
            '<p class="muted">Descargá el archivo original desde el botón del encabezado.</p>'
          : '<p>Trajimos el PDF original tal como lo emitió ' + inst.name + '. El Portal lo guarda sin leerlo ni interpretarlo.</p>' +
            '<div class="btn-row mt-4"><button type="button" class="btn btn-primary" data-action="doc-view" data-id="doc-' + s.id + '">' + ic('eye', 18) + 'Ver documento</button></div>' +
            '<p class="file-meta">' + ic('file', 18) + '<span>' + P.fileMeta(s) + '</span></p>' +
            '<p class="disclaimer">' + ic('info', 18) + '<span>Si tenés dudas sobre los resultados, consultá con tu profesional de salud.</span></p>') + '</section>';
    } else if (s.results) {
      main += '<section class="card" aria-labelledby="h-res">' + cardHead('Resultados', null, 'h-res') +
        '<p class="muted">Valores tal como los informó ' + inst.name + '.</p>' +
        '<table class="rtable"><thead><tr><th scope="col">Determinación</th><th scope="col">Resultado</th><th scope="col">Referencia del laboratorio</th></tr></thead><tbody>' +
        s.results.map((x) => '<tr><th scope="row">' + x[0] + '</th><td data-l="Resultado" class="num"><b>' + x[1] + '</b>' + (x[2] ? ' <span class="unit">' + x[2] + '</span>' : '') + '</td><td data-l="Referencia" class="num">' + x[3] + '</td></tr>').join('') +
        '</tbody></table>' +
        '<p class="disclaimer">' + ic('info', 18) + '<span>El portal organiza tus resultados pero no los interpreta. Si tenés dudas, consultá con tu profesional de salud.</span></p>' +
        '</section>';
    } else {
      main += '<section class="card" aria-labelledby="h-img">' + cardHead(s.type === 'imagenes' ? 'Imágenes e informe' : 'Registro e informe', null, 'h-img') +
        '<div class="img-strip">' + Array.from({ length: Math.min(s.images || 1, 4) }, (_, i) => '<button type="button" class="img-tile" data-action="doc-view" data-id="doc-' + s.id + '" aria-label="Ver imagen ' + (i + 1) + ' en el documento original"><span class="paper-scan"></span></button>').join('') + '</div>' +
        '<p class="muted mt-4">El informe completo del profesional está en el documento original.</p></section>';
    }
    if (s.remoteStatus !== 'remote_missing') main += explainStudy(s, available, isDicomZip);
    main += '<section class="card" aria-labelledby="h-gen">' + cardHead('Información general', null, 'h-gen') +
      '<dl class="dl-grid">' +
      '<div><dt>Tipo</dt><dd>' + t.label + '</dd></div>' +
      '<div><dt>Fecha de realización</dt><dd class="num">' + P.fmt(s.date) + '</dd></div>' +
      '<div><dt>Fecha del informe</dt><dd class="num">' + (s.reportDate ? P.fmt(s.reportDate) : s.origin === 'agente' ? 'Sin dato' : 'Pendiente') + '</dd></div>' +
      '<div><dt>Solicitado por</dt><dd>' + P.esc(s.requestedBy) + '</dd></div>' +
      '<div><dt>N.º de protocolo</dt><dd class="num">' + P.esc(s.protocol || 'Sin dato') + '</dd></div>' +
      (s.providerStatus ? '<div><dt>Estado en la institución</dt><dd>' + P.esc(s.providerStatus) + '</dd></div>' : '') +
      '<div><dt>Institución</dt><dd>' + P.instBadge(s.inst) + '</dd></div>' +
      '</dl></section>';
    main += driveManage;

    const how = s.importedAt
      ? 'Lo trajiste vos con «Traer mis estudios» el <span class="num">' + P.fmt(s.importedAt) + '</span>.'
      : P.authorization(s.inst) && P.authorization(s.inst).mode === 'autorizada'
        ? 'Llegó por la autorización que diste a ' + inst.name + '.'
        : inst.name + ' lo envió a tu portal automáticamente.';

    const side =
      (available && doc
        ? isDicomZip
          ? '<section class="card doc-card" aria-labelledby="h-doc">' + cardHead('Archivo original DICOM', null, 'h-doc') +
            '<p class="file-meta">' + ic('file', 18) + '<span>' + P.fileMeta(s) + '</span></p>' +
            '<p class="muted">El Portal conserva el ZIP original y no interpreta ni muestra sus imágenes.</p><p class="muted">' + (s.file && s.file.storageBackend === 'google_drive' ? 'Guardado en tu Google Drive, disponible para esta cuenta desde otros dispositivos.' : 'Guardado en este navegador y dispositivo. No se sincroniza con otros equipos. Si borrás los datos del navegador, este archivo se elimina.') + '</p></section>'
          : s.file ? '' : '<section class="card doc-card" aria-labelledby="h-doc">' + cardHead('Documento original', null, 'h-doc') +
          '<p class="file-meta">' + ic('file', 18) + '<span>' + P.fileMeta(s) + '</span></p>' +
          '<div class="btn-row"><button type="button" class="btn btn-secondary" data-action="doc-view" data-id="' + doc.id + '">' + ic('eye', 18) + 'Ver documento</button>' +
          '<button type="button" class="btn btn-secondary" data-action="doc-download" data-id="' + doc.id + '">' + ic('download', 18) + 'Descargar</button></div></section>'
        : '') +
      '<section class="card" aria-labelledby="h-prov">' + cardHead('Procedencia', null, 'h-prov') +
      '<div class="prov-block">' + P.mono(s.inst, 'lg') + '<div><p class="prov-name">' + inst.name + '</p><p class="muted">' + P.instSub(inst) + '</p></div></div>' +
      '<ul class="prov-steps"><li>' + ic('calendar', 18) + '<span>Estudio realizado el <b class="num">' + P.fmt(s.date) + '</b></span></li>' +
      (s.reportDate ? '<li>' + ic('file-check', 18) + '<span>Informe emitido el <b class="num">' + P.fmt(s.reportDate) + '</b></span></li>' : '') +
      '<li>' + ic(s.importedAt ? 'import' : 'link', 18) + '<span>' + how + '</span></li></ul></section>' +
      (shares.length
        ? '<section class="card" aria-labelledby="h-acc">' + cardHead('Accesos activos', null, 'h-acc') +
          '<ul class="access-list">' + shares.map(accessRow).join('') + '</ul></section>'
        : '');

    const html =
      '<nav class="crumbs" aria-label="Ruta"><a href="#/estudios">Estudios</a>' + ic('chevron-right', 16) + '<span aria-current="page">' + P.esc(P.studyName(s)) + '</span></nav>' +
      '<header class="detail-head">' +
      '<div class="detail-title">' + P.typeTile(s.type, 'lg') +
      '<div><h1 class="page-title" tabindex="-1">' + P.esc(P.studyName(s)) + '</h1>' +
      '<p class="detail-meta"><span>' + t.label + '</span><span>' + ic('calendar', 18) + P.fmtLong(s.date) + '</span>' + P.instBadge(s.inst) + P.studyStatus(s, true) + '</p>' +
      (s.studyType ? '<p class="muted">' + P.esc(s.studyType) + ' · Documento PDF original</p>' : '') + '</div></div>' +
      (available
        ? '<div class="detail-actions">' +
          '<button type="button" class="btn ' + (isDicomZip ? 'btn-primary' : 'btn-secondary') + '" data-action="doc-download" data-id="doc-' + s.id + '">' + ic('download', 18) + '<span>' + (isDicomZip ? 'Descargar estudio original' : 'Descargar') + '</span></button>' +
          '<button type="button" class="btn btn-accent" data-action="share" data-id="' + s.id + '">' + ic('share', 18) + '<span>Compartir</span></button></div>'
        : '') +
      '</header>' +
      '<div class="detail-grid"><div class="detail-main">' + main + '</div><aside class="detail-side">' + side + '</aside></div>';

    return { title: P.studyName(s) + ' · Estudios', html };
  };

  function accessRow(sh) {
    const st = P.shareStatus(sh);
    const s = P.study(sh.studyId);
    return (
      '<li class="access">' +
      '<span class="access-icon" aria-hidden="true">' + ic('link', 18) + '</span>' +
      '<div class="access-main"><p class="access-name">' + P.esc(sh.recipient || 'Enlace sin nombre') + (s ? ' <span class="muted">· ' + P.esc(P.studyName(s)) + '</span>' : '') + '</p>' +
      '<p class="access-sub">' + (st === 'activo' ? 'Vence el <span class="num">' + P.fmtDateTime(sh.expires) + '</span> (' + P.fromNow(sh.expires) + ')' : st === 'revocado' ? 'Revocado' : 'Venció el <span class="num">' + P.fmt(sh.expires) + '</span>') + '</p></div>' +
      (st === 'activo'
        ? P.badge('success', 'Activo', 'check') + '<button type="button" class="btn btn-danger-ghost btn-sm" data-action="revoke" data-id="' + sh.id + '">Revocar</button>'
        : P.badge('neutral', st === 'revocado' ? 'Revocado' : 'Vencido', 'ban')) +
      '</li>'
    );
  }
  P.accessRow = accessRow;

  /* Visor de documento */
  A['doc-view'] = (el) => {
    const d = P.doc(el.dataset.id);
    if (!d) return;
    const cloudPdf = d.file?.storageBackend === 'google_drive' && d.file.kind === 'PDF';
    if (d.file?.storageBackend === 'google_drive' && !cloudPdf) return P.openCloudDocument(d);
    const controller = cloudPdf ? new AbortController() : null;
    let url = null;
    const h = P.overlay({
      kind: 'modal',
      size: 'xl',
      className: 'ov-viewer',
      title: P.esc(d.title) + '<span class="ov-sub">' + P.esc(P.inst(d.inst).name) + ' · <span class="num">' + P.fmt(d.date) + '</span></span>',
      headActions:
        '<div class="ov-head-actions"><button type="button" class="btn btn-secondary btn-sm" data-act="dl" aria-label="Descargar">' + ic('download', 18) + '<span>Descargar</span></button>' +
        (cloudPdf ? '<button type="button" class="btn btn-secondary btn-sm" data-act="drive" aria-label="Abrir en Drive">' + ic('external', 18) + '<span>Abrir en Drive</span></button>'
          : d.studyId ? '<button type="button" class="btn btn-accent btn-sm" data-act="share" aria-label="Compartir">' + ic('share', 18) + '<span>Compartir</span></button>' : '') + '</div>',
      body: d.file && d.file.kind === 'DICOM_ZIP'
        ? '<div class="viewer"><div class="pending-row">' + ic('scan', 24) + '<div><h2 class="card-title">Estudio de imágenes DICOM</h2><p>El archivo original se conserva como ZIP. Este Portal todavía no cuenta con visor DICOM; descargalo para abrirlo con una herramienta compatible.</p><p class="viewer-foot">' + P.fileMeta(d) + '</p></div></div></div>'
        : d.file
        ? '<div class="viewer viewer-pdf" id="pdf-host"><p class="pdf-loading"><span class="spin" aria-hidden="true"></span>Abriendo el documento…</p></div>' +
          '<p class="viewer-foot">' + P.fileMeta(d) + ' · Documento original de ' + P.esc(P.inst(d.inst).name) + '</p>'
        : '<div class="viewer">' + P.sheet(d) + '</div><p class="viewer-foot">' + P.fileMeta(d) + '</p>',
      onClose: () => {
        controller?.abort();
        if (url) URL.revokeObjectURL(url);
      },
    });
    if (d.file && d.file.kind !== 'DICOM_ZIP') {
      const host = h.el.querySelector('#pdf-host');
      const pdf = cloudPdf ? P.readCloudPdf(d, controller.signal) : P.files.get(d.file.key);
      pdf.then((blob) => {
        if (h.closed) return;
        if (!blob) throw new Error('missing');
        url = URL.createObjectURL(blob);
        host.innerHTML = '<iframe class="pdf-frame" title="Documento original: ' + P.esc(d.title) + '" src="' + url + '"></iframe>';
      }).catch(error => {
        if (h.closed) return;
        host.innerHTML = P.empty({
          compact: true, icon: 'file',
          title: cloudPdf ? 'El PDF no está disponible en el visor' : 'El archivo no está en este dispositivo',
          text: cloudPdf ? P.cloudMessage(error.code || 'PDF_PREVIEW_FAILED')
            : 'Los documentos traídos se guardan en el navegador donde los trajiste. Podés volver a traerlo desde «Traer mis estudios».',
        });
      });
    }
    h.el.querySelector('[data-act="dl"]').addEventListener('click', () => P.download(d));
    h.el.querySelector('[data-act="drive"]')?.addEventListener('click', () => P.openCloudDocument(d));
    const sh = h.el.querySelector('[data-act="share"]');
    if (sh) sh.addEventListener('click', () => { h.close(); P.openShare(d.studyId); });
  };
  A['doc-download'] = (el) => { const d = P.doc(el.dataset.id); if (d) P.download(d); };
  A.share = (el) => P.openShare(el.dataset.id);
  A.revoke = async (el) => {
    const sh = P.db.shares.find((x) => x.id === el.dataset.id);
    if (!sh) return;
    const ok = await P.confirm({ title: '¿Revocar este acceso?', text: 'El enlace dejará de funcionar de inmediato. ' + P.esc(sh.recipient || 'Quien lo tenga') + ' ya no podrá ver la información.', confirmLabel: 'Revocar acceso', tone: 'danger' });
    if (!ok) return;
    sh.revoked = true;
    P.db.activity.unshift({ at: P.toISO(P.TODAY), text: 'Revocaste un acceso compartido', sub: sh.recipient || 'Enlace sin nombre' });
    P.save();
    P.toast('Acceso revocado. El enlace ya no funciona.');
    P.rerender();
  };

  /* =====================================================================
     HISTORIAL (timeline)
     ===================================================================== */
  const hist = (P.ui.hist = P.ui.hist || { kind: 'todo' });

  function events() {
    const ev = [];
    P.studyHistory().filter((s) => s.remoteStatus !== 'remote_missing').forEach((s) => ev.push({ date: s.date, kind: 'estudio', icon: P.TYPES[s.type].icon, title: P.studyName(s), sub: '', inst: s.inst, href: '#/estudios/' + s.id, tag: s.hidden ? 'Oculto de biblioteca' : s.status === 'pendiente' ? 'Resultado pendiente' : '' }));
    P.db.meds.forEach((m) => {
      ev.push({ date: m.start, kind: 'medicacion', icon: 'pill', title: 'Nueva medicación registrada', sub: m.name + ' ' + m.dose + ' · ' + m.how, inst: m.inst, href: '#/salud/medicacion' });
      if (m.end) ev.push({ date: m.end, kind: 'medicacion', icon: 'pill', title: 'Medicación finalizada', sub: m.name + ' ' + m.dose, inst: m.inst, href: '#/salud/medicacion' });
    });
    P.db.vaccines.forEach((v) => ev.push({ date: v.date, kind: 'vacuna', icon: 'syringe', title: 'Vacuna aplicada', sub: v.name + ' · ' + v.dose, inst: v.inst, href: '#/salud/vacunas' }));
    P.db.allergies.forEach((a) => ev.push({ date: a.date, kind: 'otros', icon: 'alert', title: 'Alergia registrada', sub: a.name, inst: a.inst, href: '#/salud/alergias' }));
    P.db.conditions.filter((c) => c.inst !== 'yo').forEach((c) => ev.push({ date: c.date, kind: 'otros', icon: 'clipboard', title: 'Enfermedad o cirugía registrada', sub: c.name, inst: c.inst, href: '#/salud/antecedentes' }));
    P.db.documents.filter((d) => d.kind !== 'otros').forEach((d) => ev.push({ date: d.date, kind: 'documento', icon: 'file', title: d.title, sub: P.DOC_KINDS[d.kind], inst: d.inst, docId: d.id }));
    const byDay = {};
    P.db.imports.forEach((im) => { const k = (im.date || '').slice(0, 10) + '|' + im.inst; (byDay[k] = byDay[k] || { date: (im.date || '').slice(0, 10), inst: im.inst, count: 0 }).count += im.count || 0; });
    Object.values(byDay).forEach((im) => ev.push({ date: im.date, kind: 'actividad', icon: 'import', title: 'Trajiste ' + P.plural(im.count, 'estudio', 'estudios'), sub: 'Con «Traer mis estudios»', inst: im.inst, href: '#/estudios', order: 1 }));
    return ev.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.order || 0) - (a.order || 0)));
  }

  function timelineHTML() {
    const kinds = { todo: ['estudio', 'medicacion', 'vacuna', 'documento', 'otros'], estudio: ['estudio'], medicacion: ['medicacion'], vacuna: ['vacuna'], documento: ['documento'], otros: ['otros'], actividad: ['actividad'] };
    const list = events().filter((e) => (kinds[hist.kind] || kinds.todo).includes(e.kind));
    if (!list.length) return P.empty({ icon: 'history', title: 'Todavía no hay eventos', text: hist.kind === 'todo' ? 'Cuando traigas estudios, los vas a ver acá ordenados por fecha.' : 'Probá con otra categoría.', action: '<button class="btn btn-secondary" type="button" data-action="hist-kind" data-value="todo">Ver todo</button>' });
    const groups = [];
    list.forEach((e) => {
      const key = !e.date ? 'sin-fecha' : e.date < '2025-01-01' ? 'antes' : e.date.slice(0, 7);
      let g = groups.find((x) => x.key === key);
      if (!g) groups.push((g = { key, label: key === 'antes' ? 'Antes de 2025' : key === 'sin-fecha' ? 'Sin fecha' : P.fmtMonth(e.date), items: [] }));
      g.items.push(e);
    });
    return groups.map((g) =>
      '<section class="tl-month" aria-labelledby="m-' + g.key + '"><h2 class="tl-mh" id="m-' + g.key + '">' + g.label + ' <span>' + P.plural(g.items.length, 'evento', 'eventos') + '</span></h2><ol class="tl">' +
      g.items.map((e) => {
        const d = P.fmtDay(e.date);
        const inner = '<span class="tl-title">' + P.esc(e.title) + '</span>' + (e.sub ? '<span class="tl-sub">' + P.esc(e.sub) + '</span>' : '') +
          '<span class="tl-foot">' + P.instBadge(e.inst) + (e.tag ? P.badge(e.tag === 'Oculto de biblioteca' ? 'neutral' : 'warning', e.tag, e.tag === 'Oculto de biblioteca' ? 'eye-off' : 'alert') : '') + '</span>';
        const body = e.docId
          ? '<button type="button" class="tl-body" data-action="doc-view" data-id="' + e.docId + '">' + inner + '</button>'
          : '<a class="tl-body" href="' + e.href + '">' + inner + '</a>';
        return '<li class="tl-item' + (e.highlight ? ' is-hl' : '') + '">' +
          '<span class="tl-date">' + (g.key === 'antes' ? '<span class="num">' + e.date.slice(0, 4) + '</span>' : g.key === 'sin-fecha' ? '<span class="num">—</span><span>sin fecha</span>' : '<span class="num">' + d.day + '</span><span>' + d.mon + '</span>') + '</span>' +
          '<span class="tl-dot k-' + e.kind + '" aria-hidden="true">' + ic(e.icon, 18) + '</span>' + body + '</li>';
      }).join('') + '</ol></section>'
    ).join('');
  }

  S.historial = function () {
    const ev = events();
    const has = (k) => ev.some((e) => e.kind === k);
    const health = ['estudio', 'medicacion', 'vacuna', 'documento', 'otros'].filter(has);
    // Solo mostramos filtros con contenido; con una sola categoría de salud, «Todo» alcanza.
    const chips = [['todo', 'Tu salud']].concat(health.length > 1 ? [['estudio', 'Estudios'], ['medicacion', 'Medicación'], ['vacuna', 'Vacunas'], ['documento', 'Documentos'], ['otros', 'Alergias y enfermedades']].filter((c) => has(c[0])) : []).concat(has('actividad') ? [['actividad', 'Lo que trajiste']] : []);
    if (!chips.some((c) => c[0] === hist.kind)) hist.kind = 'todo';
    return {
      title: 'Historial',
      html:
        pageHead('Historial', 'Todo lo que pasó con tu salud, en orden y con su origen.') +
        (chips.length > 1 ? 
        '<div class="chips" role="group" aria-label="Filtrar historial">' + chips.map((c) =>
          '<button type="button" class="chip" data-action="hist-kind" data-value="' + c[0] + '" aria-pressed="' + (hist.kind === c[0]) + '">' + c[1] + '</button>').join('') + '</div>' : '') +
        '<div id="tl-root" class="tl-root">' + timelineHTML() + '</div>',
      skeleton: 'list',
    };
  };
  A['hist-kind'] = (el) => {
    hist.kind = el.dataset.value;
    document.querySelectorAll('.chips [data-action="hist-kind"]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.value === hist.kind));
    document.getElementById('tl-root').innerHTML = timelineHTML();
  };

  /* =====================================================================
     DOCUMENTOS
     ===================================================================== */
  /* Documentos reúne lo que no es un estudio (recetas, indicaciones, certificados).
     Los resultados e informes viven solo en Estudios, para que nada aparezca dos veces. */
  const dst = (P.ui.docs = P.ui.docs || { q: '', kind: 'todos' });
  const DOC_ICON = { receta: 'pill', indicaciones: 'clipboard', otros: 'file', resultado: 'file', informe: 'file' };

  function filterDocs() {
    const q = P.fold(dst.q.trim());
    return P.ownDocuments().filter((d) =>
      (dst.kind === 'todos' || d.kind === dst.kind) &&
      (!q || P.fold(d.title + ' ' + P.inst(d.inst).name + ' ' + P.DOC_KINDS[d.kind]).includes(q))
    );
  }

  function docsResults() {
    if (!P.ownDocuments().length) {
      return P.empty({
        icon: 'file',
        title: 'Todavía no tenés recetas ni indicaciones',
        text: 'Cuando una institución te envíe una receta, una indicación o un certificado, lo vas a encontrar acá. Tus resultados e informes están en Estudios.',
        action: '<a class="btn btn-secondary" href="#/estudios">' + ic('flask', 20) + 'Ir a Estudios</a>',
      });
    }
    const list = filterDocs();
    if (!list.length) {
      return P.empty({ icon: 'search', title: 'No encontramos documentos', text: 'Probá con otra palabra o elegí «Todos».', action: '<button class="btn btn-secondary" type="button" data-action="docs-clear">' + ic('rotate-ccw', 18) + 'Ver todos</button>' });
    }
    return '<p class="result-count" role="status">' + P.plural(list.length, 'documento', 'documentos') + '</p>' +
      '<ul class="list doc-rows">' + list.map((d) =>
        '<li><button type="button" class="doc-row" data-action="doc-view" data-id="' + P.esc(d.id) + '">' +
        '<span class="ty ty-doc" aria-hidden="true">' + ic(DOC_ICON[d.kind] || 'file', 22) + '</span>' +
        '<span class="study-main"><span class="study-name">' + P.esc(d.title) + '</span><span class="study-meta">' + P.DOC_KINDS[d.kind] + '</span>' +
        '<span class="study-meta-m">' + P.esc(P.inst(d.inst).name) + ' · <span class="num">' + P.fmt(d.date) + '</span></span></span>' +
        '<span class="study-inst">' + P.instBadge(d.inst) + '</span><span class="study-date num">' + P.fmt(d.date) + '</span>' +
        '<span class="study-status"></span>' + ic('chevron-right', 20, 'chev') + '</button></li>'
      ).join('') + '</ul>';
  }

  S.documentos = function () {
    const all = P.ownDocuments();
    const kinds = ['receta', 'indicaciones', 'otros'].filter((k) => all.some((d) => d.kind === k));
    const html =
      pageHead('Documentos', 'Recetas, indicaciones y certificados, con la institución que los emitió.') +
      (all.length > 8
        ? '<div class="toolbar"><label class="search"><span class="sr-only">Buscar documentos</span>' + ic('search', 20) +
          '<input type="search" data-input="docs-q" value="' + P.esc(dst.q) + '" placeholder="Buscar documentos" autocomplete="off"></label></div>'
        : '') +
      (kinds.length > 1
        ? '<div class="chips" role="group" aria-label="Tipo de documento">' + [['todos', 'Todos']].concat(kinds.map((k) => [k, P.DOC_KINDS[k]])).map((k) =>
            '<button type="button" class="chip" data-action="docs-kind" data-value="' + k[0] + '" aria-pressed="' + (dst.kind === k[0]) + '">' + k[1] + '</button>').join('') + '</div>'
        : '') +
      '<div id="docs-results">' + docsResults() + '</div>';
    return { title: 'Documentos', html, skeleton: 'list' };
  };
  const refreshDocs = () => { const el = document.getElementById('docs-results'); if (el) el.innerHTML = docsResults(); };
  IN['docs-q'] = (el) => { dst.q = el.value; refreshDocs(); };
  A['docs-kind'] = (el) => {
    dst.kind = el.dataset.value;
    document.querySelectorAll('[data-action="docs-kind"]').forEach((b) => b.setAttribute('aria-pressed', b === el));
    refreshDocs();
  };
  A['docs-clear'] = () => { Object.assign(dst, { q: '', kind: 'todos' }); P.rerender(); };

  /* =====================================================================
     PERFIL
     ===================================================================== */
  const PERFIL_TABS = [['datos', 'Mis datos'], ['seguridad', 'Seguridad'], ['privacidad', 'Privacidad']];

  S.perfil = function (r) {
    const tab = PERFIL_TABS.some((t) => t[0] === r.parts[1]) ? r.parts[1] : 'datos';
    const tabs = '<div class="tabs" role="tablist" aria-label="Secciones del perfil">' + PERFIL_TABS.map((t) =>
      '<a class="tab" role="tab" href="#/perfil/' + t[0] + '" aria-selected="' + (t[0] === tab) + '"' + (t[0] === tab ? ' aria-current="page"' : '') + '>' + t[1] + '</a>').join('') + '</div>';
    const head =
      '<header class="profile-head">' + P.avatar('lg') +
      '<div><h1 class="page-title" tabindex="-1">' + (P.userName() ? P.esc(P.userName()) : 'Mi cuenta') + '</h1><p class="page-sub">' + (P.googleUser && P.googleUser.email ? P.esc(P.googleUser.email) : 'Preferencias y privacidad de tus estudios.') + '</p></div></header>';
    const body = { datos: perfilDatos, seguridad: perfilSeguridad, privacidad: perfilPrivacidad }[tab]() + (P.renderDrivePanel ? P.renderDrivePanel() : '');
    return { title: PERFIL_TABS.find((t) => t[0] === tab)[1] + ' · Mi perfil', html: head + tabs + '<div class="tab-panel" role="tabpanel">' + body + '</div>' };
  };

  /* Comodidad de lectura: cada persona ajusta letra, contraste y movimiento a su medida (se guarda en este navegador).
     Si el sistema ya pide alto contraste o menos movimiento, el CSS lo respeta aunque acá quede en «Normal». */
  const COMFORT = [
    ['textSize', 'Tamaño de la letra', 'Agranda la letra de todo el portal.', [['normal', 'Normal', 'aa'], ['grande', 'Grande', 'aa-lg'], ['muy-grande', 'Muy grande', 'aa-xl']]],
    ['contrast', 'Contraste', 'Oscurece los textos grises y los bordes. Ayuda a leer con poca vista o al sol.', [['normal', 'Normal'], ['alto', 'Alto']]],
    ['motion', 'Movimiento', 'Quita las animaciones de la pantalla.', [['normal', 'Normal'], ['reducido', 'Reducido']]],
  ];
  const comfortSeg = (c) => '<div class="seg seg-type" role="radiogroup" aria-label="' + c[1] + '">' +
    c[3].map(o => '<button type="button" role="radio" class="seg-btn" data-action="pref" data-pref="' + c[0] + '" data-value="' + o[0] + '" aria-checked="' + (P.db[c[0]] === o[0]) + '">' + (o[2] ? '<span class="' + o[2] + '" aria-hidden="true">Aa</span>' : '') + o[1] + '</button>').join('') + '</div>';
  function perfilDatos() {
    return '<section class="settings" aria-labelledby="h-lectura"><h2 class="sec-title" id="h-lectura">Comodidad de lectura</h2>' +
      COMFORT.map(c => '<div class="set-row"><div class="set-t"><p class="set-name">' + c[1] + '</p><p class="muted">' + c[2] + '</p></div>' + comfortSeg(c) + '</div>').join('') +
      '<p class="muted set-foot">Estos ajustes se guardan en este navegador.' + (P.authMode === 'google' ? '' : ' Tus archivos también: si borrás sus datos, tendrás que volver a importarlos.') + '</p></section>';
  }
  function perfilSeguridad() {
    return '<div class="profile-grid"><section class="card">' + cardHead('Acceso al Portal') +
      '<p>La sesión del Portal habilita tus importaciones y archivos.</p><button type="button" class="btn btn-secondary mt-4" data-action="logout">Cerrar sesión</button></section>' +
      '<section class="card">' + cardHead('Actividad reciente') +
      (P.db.activity.length ? '<ol class="activity">' + P.db.activity.slice(0, 8).map(a => '<li><span class="activity-dot" aria-hidden="true"></span><div><p>' + P.esc(a.text) + '</p><p class="muted">' + P.esc(a.sub) + ' · ' + P.fmtDateTime(a.at) + '</p></div></li>').join('') + '</ol>' : '<p class="muted">Todavía no hay actividad registrada.</p>') + '</section></div>';
  }
  function perfilPrivacidad() {
    const active = P.db.shares.filter((s) => P.shareStatus(s) === 'activo');
    const past = P.db.shares.filter((s) => P.shareStatus(s) !== 'activo');
    return (
      '<div class="privacy-intro">' + ic('shield', 24) + '<div><p class="privacy-t">Vos decidís qué compartir y durante cuánto tiempo.</p><p class="muted">Acá ves quién tiene acceso a tu información y podés quitarlo cuando quieras.</p></div></div>' +
      '<div class="profile-grid">' +
      '<section class="card" aria-labelledby="h-shares">' + cardHead('Accesos compartidos', null, 'h-shares') +
      (active.length
        ? '<ul class="access-list">' + active.map(accessRow).join('') + '</ul>'
        : P.empty({ compact: true, icon: 'link', title: 'No tenés accesos activos', text: 'Para compartir, abrí un estudio y elegí «Compartir».' })) +
      (past.length ? '<h3 class="sub-h">Vencidos o revocados</h3><ul class="access-list access-list-past">' + past.map(accessRow).join('') + '</ul>' : '') +
      '</section>' +
      '<section class="card" aria-labelledby="h-auth">' + cardHead('Instituciones autorizadas', null, 'h-auth') +
      '<p class="muted">Pueden enviar información a tu historial. Quitar una autorización no borra lo que ya está guardado.</p>' +
      '<ul class="setting-list mt-2">' + P.db.authorizations.map((a) => {
        const i = P.inst(a.inst);
        return '<li class="setting">' + P.mono(a.inst, 'md') + '<div><p class="setting-name">' + i.name + '</p><p class="muted">' +
          (a.mode === 'red' ? 'Conexión institucional' : 'Autorizada por vos') + ' · desde <span class="num">' + P.fmt(a.since) + '</span></p></div>' +
          '<button type="button" class="btn btn-danger-ghost btn-sm" data-action="remove-auth" data-id="' + a.inst + '">Quitar</button></li>';
      }).join('') + '</ul>' +
      '<a class="btn btn-secondary mt-4" href="#/traer">' + ic('plus', 18) + 'Conectar otra institución</a>' +
      '</section></div>'
    );
  }

  const PREF_MSG = {
    textSize: { normal: 'Volviste al tamaño de letra normal.', grande: 'Ahora la letra se ve más grande.', 'muy-grande': 'Ahora la letra se ve mucho más grande.' },
    contrast: { normal: 'Volviste al contraste normal.', alto: 'Activaste el alto contraste.' },
    motion: { normal: 'Volvieron las animaciones.', reducido: 'Quitamos las animaciones.' },
  };
  A.pref = (el) => {
    const key = el.dataset.pref, value = el.dataset.value;
    if (!PREF_MSG[key] || !PREF_MSG[key][value]) return;
    P.db[key] = value; P.db.comfortAsked = true; P.save(); P.applyPrefs();
    document.querySelectorAll('[data-action="pref"][data-pref="' + key + '"]').forEach((b) => b.setAttribute('aria-checked', b.dataset.value === value));
    P.toast(PREF_MSG[key][value], { icon: 'type' });
  };
  A['comfort-close'] = () => {
    P.db.comfortAsked = true; P.save();
    const card = document.querySelector('.comfort');
    if (card) card.remove();
    const h = document.querySelector('#view h1'); if (h) h.focus({ preventScroll: true });
  };
  A['remove-auth'] = async (el) => {
    const i = P.inst(el.dataset.id);
    const ok = await P.confirm({ title: '¿Quitar la autorización a ' + i.name + '?', text: 'No va a enviar información nueva a tu historial. Lo que ya está guardado se mantiene. Podés volver a conectarla cuando quieras.', confirmLabel: 'Quitar autorización', tone: 'danger' });
    if (!ok) return;
    P.db.authorizations = P.db.authorizations.filter((a) => a.inst !== i.id);
    P.db.activity.unshift({ at: P.toISO(P.TODAY), text: 'Quitaste la autorización a ' + i.name, sub: 'Privacidad' });
    P.save();
    P.toast(i.name + ' ya no puede enviar información nueva.');
    P.rerender();
  };

  S.ayuda = function () {
    const faq = [
      ['¿De dónde sale la información de mi portal?', 'De los estudios que elegiste traer desde las instituciones disponibles. Cada estudio conserva su origen y su archivo original.'],
      ['¿Cómo traigo estudios de otro laboratorio?', 'Entrá a Estudios y tocá «Traer mis estudios». Elegís la institución, iniciás sesión en su sitio oficial y elegís qué estudios guardar.'],
      ['¿El portal guarda mi contraseña de otras instituciones?', 'No. La contraseña la escribís solo en el sitio de cada institución. El portal recibe únicamente tu autorización para buscar estudios, y podés quitarla cuando quieras.'],
      ['¿Quién puede ver mis datos?', 'Solo vos. Si compartís un estudio, elegís qué incluir y por cuánto tiempo, y podés revocar el acceso en cualquier momento desde Mi perfil → Privacidad.'],
      ['¿El portal interpreta mis resultados?', 'No. El portal organiza tu información tal como la informan las instituciones. Para entender un resultado, consultá con tu profesional de salud.'],
      ['Veo un dato incorrecto, ¿qué hago?', 'Avisale a la institución que lo registró; figura en «Origen» debajo de cada dato. Ellos pueden corregirlo en su sistema.'],
    ];
    return {
      title: 'Ayuda',
      html:
        pageHead('Ayuda', 'Respuestas a las preguntas más comunes.') +
        '<div class="help-grid"><div class="qa">' + faq.map((f) =>
          '<details class="qa-item"><summary><span>' + f[0] + '</span>' + ic('plus', 20, 'qa-ic') + '</summary><div class="qa-a"><p>' + f[1] + '</p></div></details>').join('') + '</div>' +
        '<div class="help-side">' + P.helpPanel() + '<aside class="panel help-contact"><h2 class="sec-title">¿Tenés estudios en otra institución?</h2><p class="muted mt-2">Elegí una institución disponible e importá los archivos que quieras conservar.</p><a class="btn btn-accent mt-4" href="#/traer">' + ic('import', 20) + 'Traer mis estudios</a>' +
        '<p class="help-med">' + ic('info', 18) + '<span>Por consultas médicas, comunicate con tu institución de salud.</span></p></aside></div></div>',
    };
  };
})();
