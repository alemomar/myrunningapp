/* App V2 (repris du prototype « refonte progression ») : calculs purs (ni réseau, ni écriture, ni écran). Seuils dans
   reglages.js. Réutilise sans les modifier les fonctions de logic.js : allures conseillées (VDOT), allure par km, dérive
   cardiaque, zones cardio, cadence, records. Testé dans app/test.html.
   26/10 (retours d'Omar) : bilan toujours donné (passages à la même allure), découpage en 3 catégories, allures par effort.
   31/10 (choix d'Omar) : « Tempo » est un vrai type ; répartition du cœur jugée selon le type de sortie (choix 16). */
const Calc = (() => {
  const JOUR = 86400000, SEM = 7 * JOUR, MOIS_J = 30.44;
  const moyenne = (a) => a.length ? a.reduce((x, v) => x + v, 0) / a.length : null;
  const med = (a) => { const s = a.filter((v) => v != null && !Number.isNaN(v)).sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
  const kmTxt = (m) => String(Math.round(m / 100) / 10).replace(".", ",");
  const allureTxt = (s) => s == null ? "—" : fmtKmPace(s);
  const plur = (n, un, plusieurs) => `${n} ${n > 1 ? plusieurs : un}`;
  const maj = (t) => t.charAt(0).toUpperCase() + t.slice(1);

  /* ---------- Une sortie ---------- */
  function versSortie(row) {
    const ts = Date.parse(row.start_date);
    const dist = Number(row.distance_km) || 0, dur = Number(row.duration_sec) || 0;
    return {
      id: row.id, ts, type: normalizeSessionType(row.type) || "Other", appleType: row.apple_type || null,
      dist, dur, allure: dist > 0 && dur > 0 ? dur / dist : null,
      fc: Number(row.avg_hr) || null, fcMax: Number(row.peak_hr) || null, cad: Number(row.avg_cadence) || null,
      rpe: row.pain_ratings && row.pain_ratings.rpe != null ? Number(row.pain_ratings.rpe) : null,
      stats: row.include_in_stats !== false, hr: Array.isArray(row.hr_series) ? row.hr_series : null,
      pace: Array.isArray(row.pace_series) ? row.pace_series : null,
      lapMarkers: Array.isArray(row.lap_markers) ? row.lap_markers : null,
      fracWorkManual: Number(row.frac_work_manual) || null, fracRecoveryManual: Number(row.frac_recovery_manual) || null,
      manuel: row.apple_type === "Manuel",   // saisie à la main dans l'app (MANUAL_RUN_MARKER de logic.js)
      typeVerifie: row.type_checked === true,   // type choisi ou confirmé par le coureur (D109) : il passe avant le cœur
      notes: row.notes || null, ratings: row.pain_ratings || null,   // repris tels quels si une saisie fusionne (mergedRunPatch)
    };
  }
  const estCourse = (s) => RUNNING_RUN_TYPES.includes(s.type) && s.stats && s.dist > 0 && s.allure > 0;
  // Doublon Whoop (26/11, course d'Omar du 24/11) : quand la montre tarde à remonter sur l'iPhone, la séance repérée par le
  // Whoop part seule (0 km), puis celle de la montre arrive à côté. Une sortie sans distance recouverte au moins à moitié par
  // une sortie avec distance est la même séance : on ne garde que celle de la montre (l'autre reste dans la base).
  function sansDoublons(sorties) {
    const avecKm = sorties.filter((s) => s.dist > 0 && !s.manuel);
    const recouvre = (s, o) => Math.min(s.ts + s.dur * 1000, o.ts + o.dur * 1000) - Math.max(s.ts, o.ts) >= s.dur * 500;
    return sorties.filter((s) => s.manuel || s.dist > 0 || !(s.dur > 0) || !avecKm.some((o) => o.id !== s.id && recouvre(s, o)));
  }

  // Montres peu détaillées (29/10, question d'Omar sur Garmin) : Garmin n'envoie à Apple Santé qu'un cœur toutes les 2 min et
  // une allure toutes les ~10 min. La courbe et les zones ne sont alors pas fiables, mais le cœur moyen de la sortie l'est.
  const mesures = (serie, cle) => (serie || []).filter((p) => p && p[cle] > 0);
  const coeurMoyenOk = (s, reg) => { const r = reg || REGLAGES; return s.fc > 0 && (coeurFiable(s, r) || (s.dur > 0 && mesures(s.hr, "hr").length >= s.dur / r.coeurMoyenIntervalleMaxSec)); };
  // Zones avec un cœur moins détaillé (29/10, test d'Omar : sur 9 sorties, verdict des zones identique 9 fois sur 9) : il suffit
  // d'une mesure toutes les 3 min au plus, sur au moins 70 % de la sortie.
  function coeurZonesOk(s, reg) {
    const r = reg || REGLAGES;
    if (coeurFiable(s, r)) return true;
    const t = mesures(s.hr, "hr").map((p) => p.t).sort((a, b) => a - b);
    return s.dur > 0 && t.length >= 2 && t.length >= s.dur / r.coeurMoyenIntervalleMaxSec && (t[t.length - 1] - t[0]) / s.dur >= r.coeurFiableCouverture;
  }
  const allureDetaillee = (s, reg) => s.dur > 0 && mesures(s.pace, "pace").length / s.dur * 60 >= (reg || REGLAGES).allureDetailleeParMin;
  // Écart habituel entre deux mesures de cœur d'une sortie, en secondes (« toutes les 2 min »).
  function intervalleCoeur(s) {
    const t = mesures(s.hr, "hr").map((p) => p.t).sort((a, b) => a - b), d = [];
    for (let i = 1; i < t.length; i++) if (t[i] > t[i - 1]) d.push(t[i] - t[i - 1]);
    return med(d);
  }
  // Ta montre sur tes dernières courses (hors saisies à la main) : cœur détaillé ? allure détaillée ? intervalle de cœur habituel.
  function detailMontre(sorties, nowTs, reg) {
    const r = reg || REGLAGES, l = sorties.filter((s) => estCourse(s) && !s.manuel && !s.local && s.ts <= nowTs).slice(-r.detailSorties);
    if (!l.length) return { coeur: true, zones: true, allure: true, intervalle: null };
    return { coeur: l.filter((s) => coeurFiable(s, r)).length * 2 >= l.length, zones: l.filter((s) => coeurZonesOk(s, r)).length * 2 >= l.length,
      allure: l.filter((s) => allureDetaillee(s, r)).length * 2 >= l.length,
      intervalle: med(l.map(intervalleCoeur).filter((v) => v != null)) };
  }
  // Démo « Voir comme une Garmin » (Profil › Écrans de démonstration) : une sortie telle que Garmin l'envoie à Apple Santé
  // (cœur moyenné toutes les 2 min, allure moyenne toutes les ~10 min, pas de tours ; cœur moyen et max tirés de ces relevés,
  // comme le fait RunSync). Calcul sur le téléphone, rien n'est écrit.
  function commeGarmin(row) {
    const hr = mesures(row.hr_series, "hr").sort((a, b) => a.t - b.t), pc = mesures(row.pace_series, "pace").sort((a, b) => a.t - b.t);
    const fenHr = []; let i = 0;
    for (let t0 = 0; hr.length && t0 < hr[hr.length - 1].t; t0 += 120) {
      let n = 0, somme = 0;
      while (i < hr.length && hr[i].t <= t0 + 120) { if (hr[i].t > t0) { somme += hr[i].hr; n++; } i++; }
      if (n) fenHr.push({ t: t0 + 120, hr: Math.round(somme / n) });
    }
    const fenPc = []; let prev = 0, t0 = 0, d = 0, du = 0;
    pc.forEach((p) => { const dt = p.t - prev; prev = p.t; if (dt <= 0 || dt > 120) return; d += dt * 1000 / p.pace; du += dt;
      if (p.t - t0 >= 593 && d > 0) { fenPc.push({ t: p.t, pace: Math.round(du / (d / 1000)) }); t0 = p.t; d = 0; du = 0; } });
    if (d > 0) fenPc.push({ t: prev, pace: Math.round(du / (d / 1000)) });
    // RunSync tire le cœur moyen et le cœur max des mesures d'Apple Santé : avec une Garmin, des relevés toutes les 2 min.
    const moy = fenHr.length ? Math.round(fenHr.reduce((a, p) => a + p.hr, 0) / fenHr.length) : row.avg_hr, max = fenHr.length ? Math.max(...fenHr.map((p) => p.hr)) : row.peak_hr;
    return { ...row, hr_series: hr.length ? fenHr : row.hr_series, pace_series: pc.length ? fenPc : row.pace_series, lap_markers: null, avg_hr: moy, peak_hr: max };
  }

  // Cœur fiable : au moins une mesure toutes les 30 s en moyenne, sur au moins 70 % de la sortie.
  const cacheFiable = new Map();
  function coeurFiable(s, reg) {
    const r = reg || REGLAGES, cle = `${s.id}|${s.ts}|${(s.hr || []).length}|${r.coeurFiableIntervalleSec}|${r.coeurFiableCouverture}`;
    if (cacheFiable.has(cle)) return cacheFiable.get(cle);
    const pts = (s.hr || []).filter((p) => p && p.hr > 0);
    let ok = false;
    if (pts.length >= 2 && s.dur > 0) {
      const ts = pts.map((p) => p.t).sort((a, b) => a - b);
      ok = pts.length >= s.dur / r.coeurFiableIntervalleSec && (ts[ts.length - 1] - ts[0]) / s.dur >= r.coeurFiableCouverture;
    }
    cacheFiable.set(cle, ok);
    return ok;
  }

  // Ressenti sur 10 : celui noté dans le prototype (ce téléphone), sinon la difficulté notée dans l'app.
  const ressentiDe = (s, ressentis) => (ressentis && ressentis[s.id] != null ? Number(ressentis[s.id]) : s.rpe);
  function ressentiMot(v, reg) {
    const r = reg || REGLAGES;
    return v == null ? null : v <= r.ressentiFacileMax ? "facile" : v >= r.ressentiDurMin ? "dure" : "correcte";
  }

  /* ---------- Zones d'allure (tirées de tes allures conseillées) ---------- */
  function zonesAllure(profil, sorties, nowTs, reg) {
    const r = reg || REGLAGES;
    const today = new Date(nowTs || Date.now()).toISOString().slice(0, 10);
    const prof = resolveRunnerProfile((profil && profil.goals) || {}, (profil && profil.program_settings) || {}, today);
    let a = prof ? levelPaceZones(prof.distanceKm, prof.timeSec) : null, source;
    if (a) source = `tes allures conseillées (${levelSourceText(prof)})`;
    else {
      const faciles = (sorties || []).filter((s) => s.type === "EF" && estCourse(s) && s.ts >= (nowTs || Date.now()) - 8 * SEM);
      const easy = med(faciles.map((s) => s.allure));
      if (!easy) return null;
      // Sans chrono : écarts types des allures de Daniels autour de l'allure facile (approximation, à affiner).
      a = { easy, marathon: easy * 0.87, threshold: easy * 0.83, interval: easy * 0.75, repetition: easy * 0.71 };
      source = "ton allure habituelle en sortie facile (pas de chrono dans « Ton niveau »)";
    }
    const mi = (x, y) => (x + y) / 2;
    // Bornes basses (s/km) : une allure plus LENTE que la borne appartient à la zone (index 0 = la plus lente).
    const bornes = [a.easy + r.recupEcartSec, mi(a.easy, a.marathon), mi(a.marathon, a.threshold), mi(a.threshold, a.interval)];
    return { bornes, source, conseillees: a, niveau: prof };
  }
  function zoneDe(pace, z) {
    if (pace >= z.bornes[0]) return 0;
    if (pace >= z.bornes[1]) return 1;
    if (pace >= z.bornes[2]) return 2;
    if (pace >= z.bornes[3]) return 3;
    return 4;
  }
  function zonesLibelles(z, reg) {
    const r = reg || REGLAGES, b = z.bornes, f = (v) => allureTxt(Math.round(v));
    return [`plus de ${f(b[0])}`, `${f(b[1])} à ${f(b[0])}`, `${f(b[2])} à ${f(b[1])}`, `${f(b[3])} à ${f(b[2])}`, `moins de ${f(b[3])}`]
      .map((plage, i) => ({ nom: r.zonesNoms[i], plage, couleur: r.zonesCouleurs[i] }));
  }

  /* ---------- Points d'allure lissés, recalés sur la distance, avec le cœur au même instant ---------- */
  // Trou au-delà duquel on considère une pause : 4 fois l'écart habituel entre deux mesures d'allure, au moins 15 s, au plus 2 min.
  function trouMax(pc, r) {
    const dts = [];
    for (let i = 1; i < pc.length; i++) { const d = pc[i].t - pc[i - 1].t; if (d > 0) dts.push(d); }
    return Math.min(r.pauseSec, Math.max(r.pauseMinSec || 0, (r.pauseFacteur || 0) * (med(dts) || 0)));
  }
  const cachePoints = new Map();
  function pointsAllure(s, z, reg) {
    const r = reg || REGLAGES;
    if (!z || !s.pace || !(s.dist > 0) || !(s.dur > 0)) return null;
    const cle = `${s.id}|${s.ts}|${s.pace.length}|${(s.hr || []).length}|${z.bornes.join(",")}|${r.lissageSec}|${r.pauseSec}|${r.pauseFacteur}|${r.pauseMinSec}|${r.coeurToleranceSec}|${r.coeurDecalageSec}`;
    if (cachePoints.has(cle)) return cachePoints.get(cle);
    let res = null;
    const pc = s.pace.filter((p) => p && p.pace > 0 && p.t >= 0).sort((a, b) => a.t - b.t);
    if (pc.length / s.dur * 60 >= 1) {   // au moins une mesure d'allure par minute
      const demi = r.lissageSec / 2;
      const lisse = pc.map((p, i) => {
        const fen = []; for (let j = i; j >= 0 && pc[j].t >= p.t - demi; j--) fen.push(pc[j].pace);
        for (let j = i + 1; j < pc.length && pc[j].t <= p.t + demi; j++) fen.push(pc[j].pace);
        return med(fen);
      });
      let prevT = 0; const pts = [], cap = trouMax(pc, r);
      pc.forEach((p, i) => { const dt = p.t - prevT; prevT = p.t; if (dt > 0 && dt <= cap) pts.push({ t: p.t, dt, m: dt * 1000 / lisse[i], pace: lisse[i], zone: zoneDe(lisse[i], z), hr: null }); });
      const brut = pts.reduce((a, x) => a + x.m, 0);
      const ech = brut > 0 ? s.dist * 1000 / brut : 0;
      if (ech >= 0.8 && ech <= 1.25) {      // sinon les mesures sont trop loin de la distance de la sortie : jugées fausses
        pts.forEach((x) => { x.m *= ech; });
        const hr = (s.hr || []).filter((p) => p && p.hr > 0).sort((a, b) => a.t - b.t);
        // Le cœur suit l'allure avec un temps de retard : chaque mesure d'allure prend le cœur mesuré 45 s plus tard.
        if (hr.length) pts.forEach((x) => {
          const t = x.t + r.coeurDecalageSec;
          let lo = 0, hi = hr.length - 1;
          while (lo < hi) { const mid = (lo + hi) >> 1; if (hr[mid].t < t) lo = mid + 1; else hi = mid; }
          const cand = [hr[lo], hr[lo - 1]].filter(Boolean).sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
          if (cand && Math.abs(cand.t - t) <= r.coeurToleranceSec) x.hr = cand.hr;
        });
        res = pts;
      }
    }
    cachePoints.set(cle, res);
    return res;
  }

  /* ---------- Découpage automatique : 3 catégories (calme, facile, soutenu) ---------- */
  const CATEGORIE = (sg) => sg.role || sg.zone === 0 ? "calme" : sg.zone === 1 ? "facile" : "soutenu";
  function decoupage(s, z, reg) {
    const r = reg || REGLAGES, pts = pointsAllure(s, z, r);
    if (!pts) return null;
    const tempsParZone = [0, 0, 0, 0, 0]; pts.forEach((x) => { tempsParZone[x.zone] += x.dt; });
    // 1) Segments de même zone d'allure ; les plus courts (< 400 m) sont fondus dans le voisin le plus proche en allure.
    let segs = [];
    pts.forEach((x) => { const last = segs[segs.length - 1]; if (last && last.zone === x.zone) { last.m += x.m; last.sec += x.dt; } else segs.push({ zone: x.zone, m: x.m, sec: x.dt }); });
    const fusionner = () => { const out = []; segs.forEach((sg) => { const l = out[out.length - 1]; if (l && l.zone === sg.zone) { l.m += sg.m; l.sec += sg.sec; } else out.push({ ...sg }); }); segs = out; };
    for (let garde = 0; garde < 500 && segs.length > 1; garde++) {
      let iMin = -1; segs.forEach((sg, i) => { if (sg.m < r.decoupageMinM && (iMin < 0 || sg.m < segs[iMin].m)) iMin = i; });
      if (iMin < 0) break;
      const g = segs[iMin - 1], d = segs[iMin + 1], ici = segs[iMin].zone;
      const cible = !g ? d : !d ? g : (Math.abs(g.zone - ici) < Math.abs(d.zone - ici) ? g : Math.abs(g.zone - ici) > Math.abs(d.zone - ici) ? d : (g.m >= d.m ? g : d));
      cible.m += segs[iMin].m; cible.sec += segs[iMin].sec; segs.splice(iMin, 1); fusionner();
    }
    segs.forEach((sg) => { sg.role = null; });
    // Échauffement : 1er segment plus lent que le suivant, en récupération ou avant un passage soutenu. Retour au calme : dernier
    // segment plus lent que le précédent, en récupération ou à la fin d'une séance intense (une EF qui finit facile reste « facile »).
    if (segs.length > 1 && segs[0].zone < segs[1].zone && segs[0].m <= r.echauffementMaxM && (segs[0].zone === 0 || segs[1].zone >= 2)) segs[0].role = "echauffement";
    const n = segs.length;
    if (n > 2 && segs[n - 1].zone < segs[n - 2].zone && segs[n - 1].m <= r.retourCalmeMaxM && (segs[n - 1].zone === 0 || !["EF", "Long"].includes(s.type))) segs[n - 1].role = "retour";
    // 2) Regroupement en 3 catégories (retour d'Omar du 26/10 : « illisible ») : les passages soutenus voisins ne font qu'un.
    const cats = [];
    segs.forEach((sg) => {
      const cat = CATEGORIE(sg), cle = sg.role || cat, l = cats[cats.length - 1];
      if (l && l.cle === cle && !sg.role) { l.m += sg.m; l.sec += sg.sec; l.zones.add(sg.zone); }
      else cats.push({ cle, cat, role: sg.role, m: sg.m, sec: sg.sec, zones: new Set([sg.zone]) });
    });
    let debut = 0; cats.forEach((c) => { c.debutM = debut; debut += c.m; });
    const nom = (c) => c.role === "echauffement" ? "d'échauffement" : c.role === "retour" ? "de retour au calme" : c.cat === "calme" ? "lents" : c.cat === "facile" ? "faciles" : "en soutenu";
    const texte = maj(cats.map((c) => `${kmTxt(c.m)} km ${nom(c)}`).join(", ")) + ".";
    const soutenus = cats.filter((c) => c.cat === "soutenu");
    const soutenuM = soutenus.reduce((a, c) => a + c.m, 0), facileM = cats.filter((c) => c.cat === "facile").reduce((a, c) => a + c.m, 0);
    const calmeM = cats.filter((c) => c.cat === "calme").reduce((a, c) => a + c.m, 0);
    let commentaire;
    if ((s.type === "EF" || s.type === "Long") && soutenus.length) {
      const ou = soutenus.map((c) => `au ${Math.floor((c.debutM + c.m / 2) / 1000) + 1}e km`).join(" et ");   // le km où tombe le milieu du passage
      commentaire = `Une sortie facile avec ${kmTxt(soutenuM)} km plus rapides (${ou}) : elle reste classée « ${s.type === "Long" ? "longue" : "facile"} », les km rapides sont comptés à part.`;
    } else if (!soutenus.length) commentaire = "Toute la sortie en facile : c'est exactement ce qu'on attend d'une sortie d'endurance.";
    else commentaire = `${kmTxt(soutenuM)} km en soutenu sur ${kmTxt(s.dist * 1000)} km, en ${plur(soutenus.length, "passage", "passages")}.`;
    return { segments: cats, texte, commentaire, soutenuM, facileM, calmeM, tempsParZone,
      facileSec: tempsParZone[0] + tempsParZone[1], soutenuSec: tempsParZone[2] + tempsParZone[3] + tempsParZone[4] };
  }

  // Tempo ou Seuil pour une séance « Seuil » que le coureur n'a pas confirmée : la zone soutenue où elle a passé le plus de
  // temps (E19). Un type choisi par le coureur passe avant (« Tempo », ou « Seuil » vérifié).
  // V2 : un seul vocabulaire (Sortie facile, Longue, Tempo, Seuil, Fractionné, Compétition, et hors course Marche, Renfo, Autre).
  const LIBELLES = { EF: "Sortie facile", Long: "Longue", Fractionné: "Fractionné", Course: "Compétition", Seuil: "Tempo", Tempo: "Tempo", Other: "Autre" };
  function libelleType(s, dec) {
    if (s.type === "Seuil" && s.typeVerifie) return "Seuil";
    if (s.type === "Seuil" && dec) return dec.tempsParZone[3] + dec.tempsParZone[4] > dec.tempsParZone[2] ? "Seuil" : "Tempo";
    return LIBELLES[s.type] || s.type;
  }
  const nomCourt = (lib) => (lib === "Sortie facile" ? "Facile" : lib);
  // « Ta première au seuil », « tes sorties faciles »… : le type dans une phrase.
  const PREMIERE = { "Sortie facile": "Ta première sortie facile", Longue: "Ta première sortie longue", Tempo: "Ta première au tempo", Seuil: "Ta première au seuil", "Fractionné": "Ton premier fractionné", "Compétition": "Ta première compétition" };
  const TES = { "Sortie facile": "tes sorties faciles", Longue: "tes sorties longues", Tempo: "tes séances au tempo", Seuil: "tes séances au seuil", "Fractionné": "tes fractionnés", "Compétition": "tes compétitions" };

  /* ---------- Passages par zone d'allure : temps, distance, allure et cœur moyens ---------- */
  function passages(s, z, reg) {
    const pts = pointsAllure(s, z, reg);
    if (!pts) return null;
    const r = reg || REGLAGES, o = [0, 1, 2, 3, 4].map(() => ({ sec: 0, m: 0, hrSum: 0, hrSec: 0 }));
    pts.forEach((x) => { const a = o[x.zone]; a.sec += x.dt; a.m += x.m; if (x.hr != null) { a.hrSum += x.hr * x.dt; a.hrSec += x.dt; } });
    return o.map((a) => ({ sec: a.sec, m: a.m, allure: a.m > 0 ? a.sec / (a.m / 1000) : null, fc: a.hrSec >= r.coeurMinSec ? a.hrSum / a.hrSec : null }));
  }
  // Zone qui compte pour le bilan : la zone soutenue la plus longue pour une séance intense, sinon la plus longue hors récupération.
  function zoneDominante(p, type) {
    const parmi = type === "Seuil" || type === "Tempo" || type === "Fractionné" ? [2, 3, 4] : [1, 2, 3, 4];
    let best = -1; parmi.forEach((i) => { if (p[i].sec > 0 && (best < 0 || p[i].sec > p[best].sec)) best = i; });
    return best;
  }
  const ZONE_A = ["en récup", "en facile", "au tempo", "au seuil", "en fractionné"];

  /* ---------- Bilan (le « verdict » de la demande ; renommé le 26/10) ---------- */
  // Même famille de sortie : « Tempo » (choix 5) se compare aux « Seuil » enregistrés avant, qui couvraient aussi les tempos ;
  // dans cette famille, un tempo se compare aux tempos et un seuil aux seuils (classés d'après le cœur, ou par le coureur).
  const famille = (t) => (t === "Tempo" ? "Seuil" : t);
  const libSortie = (h, z, r) => libelleType(h, h.type === "Seuil" && !h.typeVerifie && z ? decoupage(h, z, r) : null);
  function habitude(s, toutes, reg, semaines, z) {
    const r = reg || REGLAGES, w = semaines || r.habitudeSemaines;
    const memes = toutes.filter((h) => h.id !== s.id && estCourse(h) && famille(h.type) === famille(s.type) && h.ts < s.ts && h.ts >= s.ts - w * SEM);
    if (famille(s.type) !== "Seuil") return memes;
    const lib = libSortie(s, z, r);
    return memes.filter((h) => libSortie(h, z, r) === lib);
  }
  const TITRES = {
    facile: "Plus facile que d'habitude à cette allure", moyenne: "Dans ta moyenne", dure: "Plus dure que d'habitude",
    rapide: "Plus rapide que d'habitude", lente: "Plus lente que d'habitude", premiere: "Ta première sortie de ce type",
  };
  const SENS = { facile: "haut", rapide: "haut", moyenne: "egal", dure: "bas", lente: "bas", premiere: "nouveau" };
  const battements = (d) => d < 0 ? `${plur(-d, "battement", "battements")} de moins que` : `${plur(d, "battement", "battements")} de plus que`;

  // 1) Tes passages à la même allure, toutes sorties confondues.
  function bilanPassages(s, toutes, z, r) {
    if (!z || !coeurFiable(s, r)) return null;
    const p = passages(s, z, r);
    if (!p) return null;
    const zi = zoneDominante(p, s.type);
    if (zi < 0 || !p[zi].fc || p[zi].sec < r.bilanMinPassageSec) return null;
    const moi = p[zi];
    // Pente cœur / allure de la personne (battements par s/km), tirée de tous ses passages des 12 dernières semaines :
    // à 10 s/km près, l'écart d'allure compte encore (plus vite = cœur plus haut).
    const tousPassages = toutes.filter((h) => h.id !== s.id && estCourse(h) && h.ts < s.ts && h.ts >= s.ts - r.bilanFenetreMaxSemaines * SEM && coeurFiable(h, r))
      .map((h) => ({ h, p: passages(h, z, r) })).filter((x) => x.p);
    const nuage = []; tousPassages.forEach((x) => x.p.forEach((q) => { if (q.sec >= r.bilanMinPassageSec && q.fc) nuage.push({ x: q.allure, y: q.fc }); }));
    let pente = nuage.length >= r.penteMinPoints ? linearRegression(nuage).slope : null;
    if (pente == null || pente > r.penteCoeurMax || pente < r.penteCoeurMin) pente = r.penteCoeurDefaut;
    for (const semaines of [r.habitudeSemaines, r.bilanFenetreMaxSemaines]) {
      const autres = tousPassages.filter((x) => x.h.ts >= s.ts - semaines * SEM && x.p[zi].sec >= r.bilanMinPassageSec && x.p[zi].fc)
        .map((x) => ({ ts: x.h.ts, allure: x.p[zi].allure, fc: x.p[zi].fc }));
      // D'abord les passages à 10 s/km près, sinon à 30 s/km près : le cœur de chacun est ramené à ton allure du jour.
      const comp = autres.filter((a) => Math.abs(a.allure - moi.allure) <= r.allureComparableSec);
      const proches = autres.filter((a) => Math.abs(a.allure - moi.allure) <= r.allureProcheMaxSec);
      let fcAtt = null, ref = null;
      const choix = comp.length >= r.minSortiesComparables ? comp : proches.length >= r.minSortiesComparables ? proches : null;
      if (choix) { fcAtt = moyenne(choix.map((a) => a.fc + pente * (moi.allure - a.allure))); ref = choix; }
      else if (autres.length >= r.minSortiesTendance) {
        const lr = linearRegression(autres.map((a) => ({ x: a.allure, y: a.fc })));
        fcAtt = lr.intercept + lr.slope * moi.allure; ref = autres;
      }
      if (fcAtt == null) continue;
      const d = Math.round(moi.fc - fcAtt), cle = d <= -r.ecartCoeurBpm ? "facile" : d >= r.ecartCoeurBpm ? "dure" : "moyenne";
      const base = `${maj(ZONE_A[zi])} (${kmTxt(moi.m)} km à ${allureTxt(moi.allure)}/km), ton cœur était à ${Math.round(moi.fc)}`;
      const compare = `comparé à ${plur(ref.length, "sortie", "sorties")} des ${semaines} dernières semaines`;
      const phrase = cle === "moyenne" ? `${base} : comme d'habitude à cette allure (${compare}).` : `${base} : ${battements(d)} d'habitude à cette allure (${compare}).`;
      return { cle, sens: SENS[cle], titre: TITRES[cle], phrase, pourquoi: POURQUOI_COEUR[cle], compare: maj(compare), base: "coeur", zone: zi, note: null, comparees: ref.length, ecartBpm: d,
        tuiles: [{ cle: "allure", label: `Allure ${ZONE_A[zi]}`, valeur: allureTxt(moi.allure), unite: "/km", habitude: allureTxt(moyenne(ref.map((a) => a.allure))) },
          { cle: "coeur", label: `Cœur ${ZONE_A[zi]}`, valeur: String(Math.round(moi.fc)), unite: "bpm", habitude: String(Math.round(fcAtt)), delta: d }] };
    }
    return null;
  }
  const POURQUOI_COEUR = { facile: "À la même allure, ton cœur battait moins vite.", dure: "À la même allure, ton cœur battait plus vite.", moyenne: "Même allure, même cœur que d'habitude." };
  // Le passage le plus long dans la zone qui fait le bilan (« Au seuil : 5,3 km sur 8,5 km »), pour une première sortie.
  function passageDominant(s, z, r) {
    if (!z) return null;
    const p = passages(s, z, r);
    if (!p) return null;
    const zi = zoneDominante(p, s.type);
    return zi < 0 || p[zi].sec < r.bilanMinPassageSec ? null : { zone: zi, m: p[zi].m, allure: p[zi].allure, fc: p[zi].fc };
  }

  function verdict(s, toutes, ressentis, reg, z) {
    const r = reg || REGLAGES;
    const vp = bilanPassages(s, toutes, z, r);
    if (vp) return vp;
    // 2) Sorties du même type, 6 puis 12 semaines.
    let hab = habitude(s, toutes, r, r.habitudeSemaines, z), semaines = r.habitudeSemaines;
    if (hab.length < r.minSortiesHabitude) { hab = habitude(s, toutes, r, r.bilanFenetreMaxSemaines, z); semaines = r.bilanFenetreMaxSemaines; }
    const res = ressentiDe(s, ressentis);
    const fiable = coeurMoyenOk(s, r);   // 29/10 : le cœur moyen suffit (Garmin), même sans courbe détaillée
    const tuileAllure = (habVal) => ({ cle: "allure", label: "Allure", valeur: allureTxt(s.allure), unite: "/km", habitude: habVal != null ? allureTxt(habVal) : null });
    const notePartielle = !fiable && s.fc ? "Données cardio partielles avec ta montre : le bilan s'appuie sur ton allure et ton ressenti." : null;
    const lib = libelleType(s, s.type === "Seuil" ? decoupage(s, z, r) : null);
    // 3) Rien à comparer : première sortie de ce type, elle devient le point de départ.
    if (hab.length < r.minSortiesHabitude) {
      const pd = coeurFiable(s, r) ? passageDominant(s, z, r) : null;   // les passages demandent la courbe détaillée
      const tuiles = pd && pd.fc ? [{ cle: "allure", label: `Allure ${ZONE_A[pd.zone]}`, valeur: allureTxt(pd.allure), unite: "/km", habitude: null },
        { cle: "coeur", label: `Cœur ${ZONE_A[pd.zone]}`, valeur: String(Math.round(pd.fc)), unite: "bpm", habitude: null }]
        : [tuileAllure(null)].concat(s.fc ? [{ cle: "coeur", label: "Cœur moyen", valeur: String(Math.round(s.fc)), unite: "bpm", habitude: null }] : []);
      return { cle: "premiere", sens: SENS.premiere, titre: PREMIERE[lib] || TITRES.premiere, base: null, note: notePartielle,
        pourquoi: "Elle devient ton point de départ : les prochaines s'y compareront.",
        compare: pd ? `${maj(ZONE_A[pd.zone])} : ${kmTxt(pd.m)} km sur ${kmTxt(s.dist * 1000)} km` : `Rien à comparer sur les ${r.bilanFenetreMaxSemaines} dernières semaines`,
        phrase: `Pas d'autre sortie de ce type sur les ${r.bilanFenetreMaxSemaines} dernières semaines : ${allureTxt(s.allure)}/km${s.fc ? `, cœur à ${Math.round(s.fc)}` : ""}. Elle devient ton point de départ : la prochaine sera comparée à celle-ci.`,
        tuiles };
    }
    const allureHab = moyenne(hab.map((h) => h.allure)), compare = `comparé à ${plur(hab.length, "sortie", "sorties")} de ce type des ${semaines} dernières semaines`;
    const compareCourt = `Comparé à ${plur(hab.length, "sortie", "sorties")} des ${semaines} dernières semaines`;
    // 29/10 (test d'Omar) : sans courbe de cœur détaillée (Garmin), le cœur moyen de toute la sortie ne dit souvent pas la même
    // chose que le cœur à la même allure : ton ressenti passe d'abord quand il est noté.
    const ressentiDabord = !coeurFiable(s, r) && res != null && moyenne(hab.map((h) => ressentiDe(h, ressentis)).filter((v) => v != null)) != null;
    // Un fractionné sans allure détaillée : ni son allure moyenne ni son cœur moyen ne se comparent (tout dépend des blocs).
    const fracSansDetail = s.type === "Fractionné" && !allureDetaillee(s, r) && !s.fracWorkManual;
    if (fiable && !ressentiDabord && !fracSansDetail) {
      const avecCoeur = hab.filter((h) => coeurMoyenOk(h, r));
      const comparables = avecCoeur.filter((h) => Math.abs(h.allure - s.allure) <= r.allureComparableSec);
      let fcAttendue = null;
      if (comparables.length >= r.minSortiesComparables) fcAttendue = moyenne(comparables.map((h) => h.fc));
      else if (avecCoeur.length >= r.minSortiesTendance) {
        const lr = linearRegression(avecCoeur.map((h) => ({ x: h.allure, y: h.fc })));
        fcAttendue = lr.intercept + lr.slope * s.allure;
      }
      if (fcAttendue != null) {
        const d = Math.round(s.fc - fcAttendue);
        const cle = d <= -r.ecartCoeurBpm ? "facile" : d >= r.ecartCoeurBpm ? "dure" : "moyenne";
        const debut = `Ton cœur à ${Math.round(s.fc)} pour ${allureTxt(s.allure)}/km`;
        const phrase = cle === "moyenne" ? `${debut} : comme d'habitude à cette allure (${compare}).` : `${debut} : ${battements(d)} d'habitude à cette allure (${compare}).`;
        return { cle, sens: SENS[cle], titre: TITRES[cle], phrase, pourquoi: POURQUOI_COEUR[cle], compare: compareCourt, base: "coeur", note: null, comparees: hab.length, ecartBpm: d,
          tuiles: [tuileAllure(allureHab), { cle: "coeur", label: "Cœur moyen", valeur: String(Math.round(s.fc)), unite: "bpm", habitude: String(Math.round(fcAttendue)), delta: d }] };
      }
    }
    const dA = s.allure - allureHab;   // > 0 : plus lent que d'habitude
    const resHab = moyenne(hab.map((h) => ressentiDe(h, ressentis)).filter((v) => v != null));
    if (res != null && resHab != null) {
      const dR = res - resHab;
      let cle = "moyenne";
      if (Math.abs(dA) <= r.allureComparableSec) { if (dR <= -r.ecartRessenti) cle = "facile"; else if (dR >= r.ecartRessenti) cle = "dure"; }
      else if (dA < 0 && dR <= 0) cle = "facile";
      else if (dA > 0 && dR >= 0) cle = "dure";
      const rh = String(Math.round(resHab * 10) / 10).replace(".", ",");
      const phrase = `${allureTxt(s.allure)}/km, trouvée « ${ressentiMot(res, r)} » (${res}/10, d'habitude ${rh}/10) : ${
        cle === "facile" ? "plus facile" : cle === "dure" ? "plus dure" : "comme"} ${cle === "moyenne" ? "tes" : "que tes"} dernières sorties de ce type (${compare}).`;
      const memeAllure = Math.abs(dA) <= r.allureComparableSec;
      const pourquoi = cle === "facile" ? (memeAllure ? "Même allure, et tu l'as trouvée plus facile." : "Plus vite que d'habitude, sans te sentir plus fatigué.")
        : cle === "dure" ? (memeAllure ? "Même allure, et tu l'as trouvée plus dure." : "Plus lente, et tu l'as trouvée plus dure.") : "Même allure, même ressenti que d'habitude.";
      return { cle, sens: SENS[cle], titre: TITRES[cle], phrase, pourquoi, compare: compareCourt, base: "ressenti", note: notePartielle, comparees: hab.length,
        tuiles: [tuileAllure(allureHab), { cle: "ressenti", label: "Ressenti", valeur: String(res), unite: "/10", habitude: rh }] };
    }
    if (fracSansDetail) {   // 29/10 : pas de « plus lent / plus rapide » trompeur ; le ressenti fera le bilan
      return { cle: "aNoter", sens: "egal", titre: res != null ? "Ressenti noté" : "Note ton ressenti", base: "ressenti", note: null, comparees: hab.length, compare: compareCourt,
        pourquoi: res != null ? `${res}/10 : il servira de repère pour tes prochains fractionnés.` : "Sans le détail de ta montre, c'est ton ressenti qui fait le bilan d'un fractionné.",
        phrase: "Fractionné sans allure détaillée : ton ressenti fait le bilan.", tuiles: [tuileAllure(null)].concat(s.fc ? [{ cle: "coeur", label: "Cœur moyen", valeur: String(Math.round(s.fc)), unite: "bpm", habitude: null }] : []) };
    }
    const cle = dA <= -r.ecartAllureSec ? "rapide" : dA >= r.ecartAllureSec ? "lente" : "moyenne";
    const phrase = cle === "moyenne" ? `${allureTxt(s.allure)}/km : comme tes sorties de ce type (${compare}).`
      : `${allureTxt(s.allure)}/km : ${Math.round(Math.abs(dA))} s/km ${cle === "rapide" ? "plus vite" : "plus lent"} que ta moyenne sur ce type de sortie (${compare}). Note ton ressenti pour un bilan plus juste.`;
    const tes = TES[lib] || "tes sorties de ce type";
    const pourquoi = cle === "moyenne" ? `Même allure que ${tes}.` : `${Math.round(Math.abs(dA))} s/km ${cle === "rapide" ? "plus vite" : "plus lent"} que ${tes}.`;
    const tuiles = [tuileAllure(allureHab)].concat(res != null ? [{ cle: "ressenti", label: "Ressenti", valeur: String(res), unite: "/10", habitude: resHab != null ? String(Math.round(resHab)) : null }] : []);
    return { cle, sens: SENS[cle], titre: TITRES[cle], phrase, pourquoi, compare: compareCourt, base: "allure", note: notePartielle, comparees: hab.length, tuiles };
  }

  function conseil(s, v, reg) {
    const c = (reg || REGLAGES).conseils;
    if (s.type === "Course") return c.course;
    if (s.type === "Fractionné" || s.type === "Seuil" || s.type === "Tempo") return c.intense;
    if (v && v.cle === "dure") return c.dure;
    if (v && v.cle === "lente") return c.lente;
    if (v && (v.cle === "facile" || v.cle === "rapide")) return c.facileFacile;
    if (v && v.cle === "moyenne") return c.moyenneFacile;
    return c.defaut;
  }

  /* ---------- Évolution sur cette distance ---------- */
  function evolution(s, toutes, reg) {
    const r = reg || REGLAGES;
    const comp = toutes.filter((h) => h.id !== s.id && estCourse(h) && famille(h.type) === famille(s.type) && Math.abs(h.dist - s.dist) <= s.dist * r.evolutionDistanceEcart
      && h.ts <= s.ts - r.evolutionDe * SEM && h.ts >= s.ts - r.evolutionA * SEM);
    if (!comp.length) return { texte: "Pas de sortie comparable il y a 2 mois : la comparaison viendra.", court: "Pas encore de sortie comparable il y a 2 mois : la comparaison viendra.", ecart: null, n: 0 };
    const avant = moyenne(comp.map((h) => h.allure)), d = Math.round(avant - s.allure);
    const plage = `${plur(comp.length, "sortie", "sorties")} de ${kmTxt(s.dist * 1000 * (1 - r.evolutionDistanceEcart))} à ${kmTxt(s.dist * 1000 * (1 + r.evolutionDistanceEcart))} km`;
    const texte = Math.abs(d) < r.evolutionMinSec ? `Sur cette distance, tu cours au même rythme qu'il y a 2 mois (${plage}).`
      : `Sur cette distance, tu cours ${Math.abs(d)} s/km ${d > 0 ? "plus vite" : "plus lentement"} qu'il y a 2 mois (${plage}).`;
    const court = Math.abs(d) < r.evolutionMinSec ? "Même rythme qu'il y a 2 mois." : `${Math.abs(d)} s/km ${d > 0 ? "plus vite" : "plus lent"} qu'il y a 2 mois.`;
    return { texte, court, ecart: d, n: comp.length };
  }

  /* ---------- Ressenti face à la mesure (V2 : une phrase, le ressenti en tête) ---------- */
  // `libelle` : le type tel qu'affiché (Tempo ou Seuil pour une séance « Seuil » de l'app), sinon celui sans découpage.
  function ressentiFaceMesure(s, v, ressentis, reg, libelle) {
    const res = ressentiDe(s, ressentis);
    if (res == null) return "Note ton ressenti pour le comparer à ce que disent tes chiffres.";
    const lib = libelle || libelleType(s, null), intense = ["Tempo", "Seuil", "Fractionné", "Compétition"].includes(lib) || s.type === "Seuil";
    if (intense && res >= 6) return `${res}/10 pour ${lib === "Fractionné" ? "un fractionné" : lib === "Compétition" ? "une compétition" : `une séance ${lib === "Tempo" ? "au tempo" : "au seuil"}`} : c'est l'effort attendu.`;
    if (!v || !v.cle || v.cle === "premiere") return `${res}/10 : ta prochaine sortie de ce type s'y comparera.`;
    if (v.base === "ressenti") return `Sans cœur fiable, c'est ton ressenti (${res}/10) qui fait le bilan, avec ton allure.`;
    // Échelle V2 : 1 à 4 facile, 5 modéré, 6 et plus soutenu ou dur.
    const mot = res >= 6 ? "dure" : res <= 4 ? "facile" : "correcte";
    const mesure = v.cle === "facile" || v.cle === "rapide" ? "facile" : v.cle === "dure" || v.cle === "lente" ? "dure" : "correcte";
    const coeur = v.base === "coeur";
    const chiffre = { dure: coeur ? "un cœur plus haut que d'habitude" : "une allure plus lente que d'habitude",
      facile: coeur ? "un cœur plus bas que d'habitude" : "une allure plus rapide que d'habitude", correcte: coeur ? "un cœur dans ta moyenne" : "une allure dans ta moyenne" }[mesure];
    if (mot === "dure" && mesure === "dure") return `${res}/10 et ${chiffre} : les deux parlent de fatigue.`;
    if (mot === "facile" && mesure === "facile") return `${res}/10 et ${chiffre} : les deux disent que tu progresses.`;
    if (mot === mesure) return `${res}/10 et ${chiffre} : rien à signaler.`;
    if (mot === "dure") return `${res}/10 avec ${chiffre} : fatigue, chaleur ou manque de sommeil jouent souvent.`;
    if (mesure === "dure") return `${res}/10, mais ${chiffre} : elle t'a demandé plus que d'habitude, garde un œil sur la récupération.`;
    return `${res}/10 et ${chiffre} : un écart normal d'une sortie à l'autre.`;
  }

  /* ---------- Ta semaine, ta série ---------- */
  function lundi(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return d.getTime(); }
  function semaine(sorties, nowTs, z, reg) {
    const r = reg || REGLAGES, l = lundi(nowTs);
    const courses = sorties.filter(estCourse);
    const bilan = (de, a) => { const c = courses.filter((s) => s.ts >= de && s.ts < a); return { n: c.length, km: c.reduce((x, s) => x + s.dist, 0), sec: c.reduce((x, s) => x + s.dur, 0), sorties: c }; };
    const cette = bilan(l, nowTs + 1), derniere = bilan(l - SEM, l);
    const avant = Array.from({ length: r.semaineMoyenneSemaines }, (_, i) => bilan(l - (i + 1) * SEM, l - i * SEM));
    const moy = { n: moyenne(avant.map((b) => b.n)), km: moyenne(avant.map((b) => b.km)), sec: moyenne(avant.map((b) => b.sec)) };
    let facile = 0, soutenu = 0;
    cette.sorties.forEach((s) => {
      const d = decoupage(s, z, r);
      if (d) { facile += d.facileSec; soutenu += d.soutenuSec; }
      else if (s.type === "EF" || s.type === "Long") facile += s.dur; else soutenu += s.dur;
    });
    const pct = facile + soutenu > 0 ? Math.round(soutenu / (facile + soutenu) * 100) : null;
    const phrase = !cette.n ? "Pas encore de sortie cette semaine : une sortie facile pour la lancer."
      : pct > r.semaineSoutenuMaxPct ? `Beaucoup d'intensité cette semaine (${pct} % en soutenu) : ta prochaine sortie, en facile.`
      : pct === 0 && cette.n >= 2 ? "Que du facile cette semaine : tu peux mettre un peu de rythme sur une sortie."
      : "Bon équilibre : surtout du facile, un peu de soutenu.";
    return { cette, derniere, moyenne: moy, facileSec: facile, soutenuSec: soutenu, soutenuPct: pct, phrase };
  }
  // Semaines d'affilée avec au moins une course (la semaine en cours compte si elle en a déjà une, sinon on part de la précédente).
  function serie(sorties, nowTs) {
    const l = lundi(nowTs), a = (deb) => sorties.some((s) => estCourse(s) && s.ts >= deb && s.ts < deb + SEM);
    let deb = a(l) ? l : l - SEM, n = 0;
    while (n < 520 && a(deb)) { n++; deb -= SEM; }
    return n;
  }

  /* ---------- Ton repère : allure facile à effort égal ---------- */
  function repere(sorties, nowTs, reg, ilYaJours) {
    const r = reg || REGLAGES;
    const faciles = sorties.filter((s) => estCourse(s) && (s.type === "EF" || s.type === "Long"));
    const avecCoeur = faciles.filter((s) => coeurMoyenOk(s, r));   // 29/10 : cœur moyen juste suffit (Garmin)
    const fcRef = med(avecCoeur.filter((s) => s.ts >= nowTs - r.repereFcRefJours * JOUR).map((s) => s.fc));
    const modeCoeur = !!fcRef && avecCoeur.filter((s) => s.ts >= nowTs - r.repereFenetreJours * JOUR).length >= r.repereMinSorties;
    const val = (s) => modeCoeur ? s.allure * s.fc / fcRef : s.allure;
    const base = modeCoeur ? avecCoeur : faciles;
    const fen = (fin) => base.filter((s) => s.ts <= fin && s.ts > fin - r.repereFenetreJours * JOUR);
    const maintenant = fen(nowTs), avant = fen(nowTs - (ilYaJours || r.repereIlYaJours) * JOUR);
    // 12/12 : les séances restent fournies (une par point dans Ton niveau), même sans assez de sorties pour la valeur du moment.
    if (maintenant.length < r.repereMinSorties) return { etat: "bientot", manque: r.repereMinSorties - maintenant.length, modeCoeur,
      points: base.filter((s) => s.ts > nowTs - 400 * JOUR).map((s) => ({ ts: s.ts, v: val(s) })) };
    const v = med(maintenant.map(val)), vAvant = avant.length >= r.repereMinSorties ? med(avant.map(val)) : null;
    const ecart = vAvant != null ? Math.round(vAvant - v) : null;   // > 0 : plus rapide qu'il y a 3 mois
    return { etat: "valeur", valeur: Math.round(v), ecart, modeCoeur, fcRef: fcRef ? Math.round(fcRef) : null, n: maintenant.length,
      points: base.filter((s) => s.ts > nowTs - 400 * JOUR).map((s) => ({ ts: s.ts, v: val(s) })) };
  }
  // Courbe du repère : un point par semaine = médiane des sorties faciles des 4 semaines précédentes (au moins 2).
  function repereCourbe(sorties, nowTs, mois, reg) {
    const r = reg || REGLAGES, rp = repere(sorties, nowTs, r, mois * MOIS_J);   // comparé au début de la période choisie
    if (rp.etat !== "valeur") return { rp, points: [] };
    const debut = nowTs - mois * MOIS_J * JOUR, pts = [];
    for (let fin = nowTs; fin >= debut; fin -= SEM) {
      const fen = rp.points.filter((p) => p.ts <= fin && p.ts > fin - r.repereFenetreJours * JOUR);
      if (fen.length >= 2) pts.unshift({ ts: fin, v: med(fen.map((p) => p.v)) });
    }
    return { rp, points: pts };
  }

  /* ---------- Tes allures par effort : EF (cœur en zone 2), Tempo (zone 3), Seuil (zone 4) ---------- */
  function allureParEffort(s, z, defs, reg) {
    const r = reg || REGLAGES;
    if (!defs || !coeurFiable(s, r)) return null;
    const pts = pointsAllure(s, z, r);
    if (!pts) return null;
    const zc = (hr) => { for (let i = 0; i < defs.length; i++) if (hr <= defs[i].max) return i; return defs.length - 1; };
    const blocs = [];
    pts.forEach((x) => {
      if (x.hr == null) return;
      const k = zc(x.hr), b = blocs[blocs.length - 1];
      if (b && b.k === k && x.t - b.fin <= 30) { b.pts.push(x); b.fin = x.t; } else blocs.push({ k, debut: x.t, fin: x.t, pts: [x] });
    });
    const o = [0, 1, 2, 3, 4].map(() => ({ sec: 0, m: 0, h: 0 }));
    blocs.forEach((b) => {
      if (b.fin - b.debut < r.effortBlocMinSec) return;
      b.pts.forEach((x) => { if (x.t - b.debut >= r.effortRetardSec) { o[b.k].sec += x.dt; o[b.k].m += x.m; o[b.k].h += x.hr * x.dt; } });
    });
    // fc (27/12) : le cœur moyen sur ces mêmes moments, pour l'efficience cardiaque.
    return o.map((a) => ({ sec: a.sec, allure: a.m > 0 ? a.sec / (a.m / 1000) : null, fc: a.sec > 0 ? a.h / a.sec : null }));
  }
  // Allure de travail d'une séance (26/11 pour le Seuil, 12/12 pour le Tempo, décisions d'Omar : « uniquement les moments de
  // seuil », jamais l'allure moyenne) : les blocs où le cœur est dans la zone k+1 ou au-dessus (Tempo : zone 3, Seuil : zone 4),
  // zones réunies pour qu'un cœur à la limite de deux zones (175-180 bpm le 26/11) ne coupe pas les blocs. Même règle de blocs
  // qu'au-dessus (90 s au moins, 30 premières s retirées).
  // Allure Work des intervalles enregistrés par la montre (séance programmée : échauffement, Work, Recovery…), ou saisie à la
  // main (22/12, décision d'Omar : 4'55 comme dans Forme le 20/12, au lieu de 5'00 lu au cœur). Rien sans intervalles : les
  // blocs devinés à l'allure se trompent sans tours (26/11 : 7'03 pour des blocs vers 5'50), le cœur prend alors le relais.
  function allureWorkMontre(s) {
    if (s.fracWorkManual) return s.fracWorkManual;
    const ip = s.lapMarkers && s.lapMarkers.length > 1 ? computeIntervalPacesFromLaps(s.pace, s.lapMarkers) : null;
    return ip && ip.work ? ip.work : null;
  }
  // Intervalles de la montre (22/12, demande d'Omar : « comme l'écran Intervals de Forme ») : une ligne par tour d'une séance
  // programmée. Work = les tours plus rapides que le milieu des tours de durée comparable (la règle de l'allure Work), sinon
  // échauffement (le 1er), retour au calme (le dernier) ou récup. Distance = durée ÷ allure (allure exacte d'Apple Santé).
  function intervallesMontre(s) {
    if (!s.lapMarkers || s.lapMarkers.length < 2) return null;
    const tours = s.lapMarkers.map((m) => ({ debut: m.start, fin: m.end, dur: m.end - m.start, allure: m.pace })).filter((t) => t.dur > 0 && t.allure > 0);
    if (tours.length < 2) return null;
    const dm = med(tours.map((t) => t.dur)), comparables = tours.filter((t) => t.dur >= dm / 2.5 && t.dur <= dm * 2.5);
    const ref = comparables.length >= 2 ? comparables : tours, milieu = med(ref.map((t) => t.allure));
    let nWork = 0;
    const lignes = tours.map((t, i) => {
      const work = ref.includes(t) && t.allure < milieu, fcs = (s.hr || []).filter((p) => p.t >= t.debut && p.t < t.fin && p.hr).map((p) => p.hr);
      return { ...t, dist: t.dur / t.allure, fc: fcs.length ? Math.round(fcs.reduce((a, v) => a + v, 0) / fcs.length) : null,
        type: work ? "work" : i === 0 ? "echauffement" : i === tours.length - 1 ? "calme" : "recup", n: work ? ++nWork : null };
    });
    return nWork ? { lignes, nWork } : null;
  }
  // Le Work d'une séance et le cœur pendant ce Work : les intervalles de la montre (cœur moyen des tours Work, pondéré par leur
  // durée), sinon les moments où le cœur est dans la zone k+1 ou au-dessus (mêmes blocs qu'allureTravail).
  function travailEtCoeur(s, z, defs, k, reg) {
    const iv = intervallesMontre(s), w = iv ? iv.lignes.filter((l) => l.type === "work" && l.fc) : [], dur = w.reduce((a, l) => a + l.dur, 0);
    if (dur > 0) return { allure: allureWorkMontre(s), fc: w.reduce((a, l) => a + l.fc * l.dur, 0) / dur };
    if (!defs || defs.length <= k) return null;
    const a = allureParEffort(s, z, defs.slice(0, k).concat([{ ...defs[k], max: Infinity }]), reg);
    return a && a[k].sec > 0 && a[k].allure && a[k].fc ? { allure: a[k].allure, fc: a[k].fc } : null;
  }
  // Efficience cardiaque (27/12, demande d'Omar : « l'allure divisée par le cœur, par type de séance ») : une mesure par séance,
  // en mètres parcourus à chaque battement (vitesse ÷ cœur : plus haut, mieux c'est). Facile : toute la sortie (au moins 3 km,
  // cœur moyen juste, comme l'efficience de l'ancienne app) ; Tempo, Seuil, Fractionné : le Work (travailEtCoeur).
  const EFF_TYPES = { ef: [["EF", "Long"], 1], tempo: [["Tempo"], 2], seuil: [["Seuil"], 3], frac: [["Fractionné"], 3] };
  function efficiences(sorties, z, defs, reg) {
    const r = reg || REGLAGES, mpb = (allure, fc) => 60000 / (allure * fc), out = {};
    Object.entries(EFF_TYPES).forEach(([cle, [types, k]]) => {
      out[cle] = sorties.filter((s) => estCourse(s) && types.includes(s.type)).map((s) => {
        if (cle === "ef") return s.dist >= EFFICIENCY_MIN_KM && coeurMoyenOk(s, r) && s.fc && s.allure ? { ts: s.ts, v: mpb(s.allure, s.fc) } : null;
        const t = travailEtCoeur(s, z, defs, k, r);
        return t ? { ts: s.ts, v: mpb(t.allure, t.fc) } : null;
      }).filter(Boolean);
    });
    return out;
  }
  function allureTravail(s, z, defs, k, reg) {
    if (!defs || defs.length <= k) return null;
    const a = allureParEffort(s, z, defs.slice(0, k).concat([{ ...defs[k], max: Infinity }]), reg);
    return a && a[k].sec > 0 ? a[k].allure : null;
  }
  // Tes allures par effort : EF, Tempo, Seuil (allure tenue cœur en zone 2, 3, 4) et Fractionné (allure de travail des blocs
  // d'effort de tes fractionnés, calcul de l'app : saisie à la main, sinon blocs de la montre, sinon blocs repérés à l'allure).
  // `ilYaMois` : la comparaison se fait avec la même fenêtre il y a 3, 6 ou 12 mois (la période choisie).
  function alluresParEffort(sorties, nowTs, mois, z, defs, reg, ilYaMois) {
    const r = reg || REGLAGES, ilYa = (ilYaMois || 3) * MOIS_J * JOUR;
    const efforts = [{ cle: "ef", k: 1, nom: "Facile", zone: "zone 2" }, { cle: "tempo", k: 2, nom: "Tempo", zone: "zone 3" }, { cle: "seuil", k: 3, nom: "Seuil", zone: "zone 4" }];
    const recents = sorties.filter((s) => estCourse(s) && s.ts > nowTs - 400 * JOUR);
    const parSortie = defs ? recents.map((s) => ({ ts: s.ts, a: allureParEffort(s, z, defs, r) })).filter((x) => x.a) : [];
    const resume = (tous, min) => {
      const fen = (fin) => tous.filter((p) => p.ts <= fin && p.ts > fin - r.effortFenetreJours * JOUR).map((p) => p.v);
      const now = fen(nowTs), avant = fen(nowTs - ilYa);
      const maintenant = now.length >= min ? med(now) : null, vAvant = avant.length >= min ? med(avant) : null;
      return { points: tous.filter((p) => p.ts >= nowTs - mois * MOIS_J * JOUR), maintenant: maintenant != null ? Math.round(maintenant) : null,
        avant: vAvant != null ? Math.round(vAvant) : null,   // la même fenêtre il y a 3 mois (ou la période choisie) : « 7'04 → 7'12 »
        ecart: maintenant != null && vAvant != null ? Math.round(vAvant) - Math.round(maintenant) : null, n: now.length };   // écart des valeurs affichées
    };
    // 26/11 puis 12/12 (Omar : « il faut que les séances soient classées en Tempo pour qu'elles s'affichent dans le graph
    // Tempo ») : Tempo et Seuil = tes courses classées ainsi, une mesure par séance, à l'allure de leurs moments de tempo (cœur
    // en zone 3 ou plus) ou de seuil (zone 4 ou plus). Le Facile reste lu au cœur ici (Ton niveau prend « Ton allure facile »).
    // 22/12 : l'allure Work des intervalles de la montre d'abord, sinon les moments au cœur dans la zone.
    const classees = (type, k) => recents.filter((s) => s.type === type).map((s) => ({ ts: s.ts, v: allureWorkMontre(s) || (defs ? allureTravail(s, z, defs, k, r) : null) })).filter((p) => p.v);
    const parType = { tempo: { pts: classees("Tempo", 2), detail: "tes séances Tempo · cœur en zone 3 ou plus" }, seuil: { pts: classees("Seuil", 3), detail: "tes séances Seuil · cœur en zone 4 ou 5" } };
    const liste = efforts.map((e) => (parType[e.cle]
      ? { ...e, parSeance: true, detail: parType[e.cle].detail, ...resume(parType[e.cle].pts, r.effortMinSorties) }
      : { ...e, detail: defs ? `cœur en ${e.zone} · ${defs[e.k - 1].max + 1} à ${defs[e.k].max} bpm` : `cœur en ${e.zone}`,
        ...resume(parSortie.filter((x) => x.a[e.k].sec >= r.effortMinSec[e.k]).map((x) => ({ ts: x.ts, v: x.a[e.k].allure })), r.effortMinSorties) }));
    // 29/10 : sans allure détaillée (Garmin : une mesure toutes les ~10 min), l'allure des blocs serait fausse : pas de mesure.
    // 12/12 : blocs que la montre n'a pas repérés → l'allure des moments au cœur en zone 4 ou plus, pour que chaque séance
    // classée Fractionné ait son point.
    const frac = recents.filter((s) => s.type === "Fractionné").map((s) => {
      const ip = s.fracWorkManual || allureDetaillee(s, r) ? getIntervalPaces({ paceSeries: s.pace, lapMarkers: s.lapMarkers, fracWorkManual: s.fracWorkManual, fracRecoveryManual: s.fracRecoveryManual }) : null;
      const v = ip && ip.work && (ip.manual || ip.workCount >= 2) ? ip.work : allureDetaillee(s, r) ? allureTravail(s, z, defs, 3, r) : null;
      return v ? { ts: s.ts, v } : null;
    }).filter(Boolean);
    liste.push({ cle: "frac", k: 4, nom: "Fractionné", zone: "blocs d'effort", parSeance: true, detail: "allure de travail de tes fractionnés", ...resume(frac, r.fracMinSorties) });
    return liste;
  }
  // Ta régularité : nombre de courses de chacune des `semaines` dernières semaines (du lundi au dimanche).
  function sortiesParSemaine(sorties, nowTs, semaines) {
    const l = lundi(nowTs), out = [];
    for (let i = semaines - 1; i >= 0; i--) { const deb = l - i * SEM; out.push({ debut: deb, n: sorties.filter((s) => estCourse(s) && s.ts >= deb && s.ts < deb + SEM).length }); }
    return out;
  }

  /* ---------- Accueil (27/10) : types de sorties, ton mois, tes semaines en couleurs ---------- */
  // Nombre de sorties par type sur les `jours` derniers jours (« Seuil » de l'app départagé en Tempo / Seuil).
  function typesSur(sorties, nowTs, jours, z, reg) {
    const out = {};
    sorties.filter((s) => estCourse(s) && s.ts > nowTs - jours * JOUR && s.ts <= nowTs).forEach((s) => {
      const lib = libelleType(s, s.type === "Seuil" ? decoupage(s, z, reg) : null); out[lib] = (out[lib] || 0) + 1;
    });
    return out;
  }
  // Ton mois : volume face au mois dernier, temps en zones cardio 1 à 5 et une phrase.
  function mois(sorties, nowTs, fmax, frepos, reg) {
    const r = reg || REGLAGES, d = new Date(nowTs);
    const bornes = (k) => [new Date(d.getFullYear(), d.getMonth() + k, 1).getTime(), new Date(d.getFullYear(), d.getMonth() + k + 1, 1).getTime()];
    const bilan = ([de, a]) => { const c = sorties.filter((s) => estCourse(s) && s.ts >= de && s.ts < a && s.ts <= nowTs); return { n: c.length, km: c.reduce((x, s) => x + s.dist, 0), sec: c.reduce((x, s) => x + s.dur, 0), sorties: c }; };
    const ce = bilan(bornes(0)), avant = bilan(bornes(-1));
    // 18a (révisions du 2 nov.) : le mois précédent à la même date, même heure (le 31 devient le dernier jour du mois précédent).
    const memeDate = new Date(d.getFullYear(), d.getMonth() - 1, Math.min(d.getDate(), new Date(d.getFullYear(), d.getMonth(), 0).getDate()), d.getHours(), d.getMinutes(), d.getSeconds()).getTime();
    const avantMemeDate = bilan([bornes(-1)[0], memeDate + 1]);
    const secs = [0, 0, 0, 0, 0]; let nCoeur = 0;
    if (fmax) ce.sorties.filter((s) => coeurZonesOk(s, r)).forEach((s) => { computeHrZoneSeconds(s.hr, fmax, frepos).secs.forEach((v, i) => { secs[i] += v; }); nCoeur++; });
    const tot = secs.reduce((a, v) => a + v, 0), pctFacile = tot > 0 ? Math.round((secs[0] + secs[1]) / tot * 100) : null;
    const phrase = !ce.n ? "Pas encore de sortie ce mois-ci : une sortie facile pour le lancer."
      : pctFacile == null ? "Ajoute des sorties avec ta montre au poignet pour voir la répartition de ton effort."
      : pctFacile >= r.moisFacileBienPct ? `${pctFacile} % de ton temps en zones 1 et 2 : surtout du facile, c'est la base qui fait progresser.`
      : pctFacile >= r.moisFacileMinPct ? `${pctFacile} % de ton temps en zones 1 et 2 : un bon mélange de facile et de soutenu.`
      : `${pctFacile} % de ton temps en zones 1 et 2 : beaucoup d'intensité, garde au moins 3 sorties sur 4 en facile.`;
    return { ce, avant, avantMemeDate, memeDate, secs, nCoeur, pctFacile, phrase, debut: bornes(0)[0], defs: fmax ? hrZoneDefs(fmax, frepos) : null };
  }
  // Tes semaines en couleurs : pour chacune des `semaines` dernières semaines, les km de chaque type de sortie.
  function semainesParType(sorties, nowTs, semaines, z, reg) {
    const l = lundi(nowTs), out = [];
    for (let i = semaines - 1; i >= 0; i--) {
      const deb = l - i * SEM, parType = {};
      sorties.filter((s) => estCourse(s) && s.ts >= deb && s.ts < deb + SEM).forEach((s) => {
        const lib = libelleType(s, s.type === "Seuil" ? decoupage(s, z, reg) : null); parType[lib] = (parType[lib] || 0) + s.dist;
      });
      out.push({ debut: deb, parType, km: Object.values(parType).reduce((a, v) => a + v, 0) });
    }
    return out;
  }

  /* ---------- Cœur sur la période ---------- */
  function zonesCardioPeriode(sorties, nowTs, mois, fmax, frepos, reg) {
    const secs = [0, 0, 0, 0, 0]; let n = 0;
    if (!fmax) return { secs, n, defs: null };
    sorties.filter((s) => estCourse(s) && s.ts >= nowTs - mois * MOIS_J * JOUR && coeurZonesOk(s, reg)).forEach((s) => {
      const res = computeHrZoneSeconds(s.hr, fmax, frepos); res.secs.forEach((v, i) => { secs[i] += v; }); n++;
    });
    return { secs, n, defs: hrZoneDefs(fmax, frepos) };
  }
  // Un indicateur sur les sorties faciles (dérive, cadence, cœur moyen) dans le temps : points sur la période, médiane des
  // 8 dernières semaines et des mêmes 8 semaines il y a 3 mois (règles de l'app, C2).
  function indicateurDansLeTemps(sorties, nowTs, mois, valeur) {
    const faciles = sorties.filter((s) => estCourse(s) && (s.type === "EF" || s.type === "Long"));
    const pts = faciles.map((s) => ({ ts: s.ts, v: valeur(s), id: s.id })).filter((p) => p.v != null);
    const fen = (fin) => pts.filter((p) => p.ts <= fin && p.ts > fin - 56 * JOUR).map((p) => p.v);
    const now = fen(nowTs), avant = fen(nowTs - 91 * JOUR);
    return { points: pts.filter((p) => p.ts >= nowTs - mois * MOIS_J * JOUR), maintenant: now.length >= 3 ? med(now) : null, nMaintenant: now.length, avant: avant.length >= 3 ? med(avant) : null };
  }
  const derive = (s) => { const d = cardiacDrift({ hrSeries: s.hr, paceSeries: s.pace, durationSec: s.dur, type: s.type }); return d ? d.pct : null; };
  const cadence = (s) => cadenceShown(s.cad, s.type);
  const coeurMoyen = (s) => (coeurMoyenOk(s) ? s.fc : null);

  /* ---------- Courses : volume, régularité, records ---------- */
  function volumeParMois(sorties, nowTs, mois) {
    const d = new Date(nowTs), out = [];
    for (let i = mois - 1; i >= 0; i--) {
      const deb = new Date(d.getFullYear(), d.getMonth() - i, 1).getTime(), fin = new Date(d.getFullYear(), d.getMonth() - i + 1, 1).getTime();
      const c = sorties.filter((s) => estCourse(s) && s.ts >= deb && s.ts < fin);
      out.push({ debut: deb, km: c.reduce((a, s) => a + s.dist, 0), n: c.length });
    }
    return out;
  }
  function regularite(sorties, nowTs, semaines) {
    const l = lundi(nowTs), out = [];
    for (let i = semaines - 1; i >= 0; i--) { const deb = l - i * SEM; out.push(sorties.some((s) => estCourse(s) && s.ts >= deb && s.ts < deb + SEM)); }
    return { semaines: out, avec: out.filter(Boolean).length };
  }
  // V2 : records 5, 10, 15 km, semi, marathon et distance max ; un record pas encore fait dit combien il manque (« encore 3 km »,
  // écart avec ta sortie la plus longue). Temps ramené à la distance exacte (règle de l'app, distanceRecordTime).
  const DISTANCES_V2 = [{ key: "5k", km: 5, label: "5 km" }, { key: "10k", km: 10, label: "10 km" }, { key: "15k", km: 15, label: "15 km" },
    { key: "semi", km: 21.0975, label: "Semi" }, { key: "marathon", km: 42.195, label: "Marathon" }];
  const enRecord = (s) => ({ id: s.id, ts: s.ts, type: s.type, distKm: s.dist, durationSec: s.dur });
  function meilleurTemps(courses, d) {
    let best = null;
    courses.slice().sort((a, b) => a.ts - b.ts).forEach((s) => { const t = distanceRecordTime(enRecord(s), d); if (t != null && (!best || t < best.t)) best = { t, id: s.id, ts: s.ts }; });
    return best;
  }
  function records(sorties) {
    const courses = sorties.filter(estCourse);
    const longue = courses.reduce((m, s) => (!m || s.dist > m.dist ? s : m), null);
    const liste = DISTANCES_V2.map((d) => { const b = meilleurTemps(courses, d);
      return { cle: d.key, label: d.label, valeur: b ? fmtDur(b.t) : null, id: b ? b.id : null, ts: b ? b.ts : null,
        manque: !b ? Math.max(1, Math.ceil(d.km - (longue ? longue.dist : 0))) : null }; });
    liste.push({ cle: "longue", label: "Max", valeur: longue ? `${kmTxt(longue.dist * 1000)} km` : null, id: longue ? longue.id : null, ts: longue ? longue.ts : null });
    return liste;
  }
  // Les records de distance battus par une sortie (face aux records d'avant elle), le plus long d'abord. Sert au plein écran.
  function recordsBattus(s, sorties) {
    if (!estCourse(s)) return [];
    const avant = sorties.filter((h) => estCourse(h) && h.ts < s.ts);
    return DISTANCES_V2.slice().reverse().map((d) => {
      const t = distanceRecordTime(enRecord(s), d), b = meilleurTemps(avant, d);
      return t != null && b && t < b.t ? { cle: d.key, label: d.label, temps: t, ancien: b.t, ancienTs: b.ts } : null;
    }).filter(Boolean);
  }
  /* ================= V2 « progression » (maquettes Claude Design du 27/10) ================= */
  // Ressenti : ce que veut dire un cran (« Soutenu · Je parlais par phrases courtes. »).
  function ressentiCran(v, reg) { const r = reg || REGLAGES; return v == null ? null : r.ressentiEchelle.find((e) => v >= e.de && v <= e.a) || null; }
  // Quelle tuile de « Ton niveau » une sortie fait bouger.
  const EFFORT_DE = { "Sortie facile": "ef", Longue: "ef", Tempo: "tempo", Seuil: "seuil", "Fractionné": "frac" };

  // Frise V2 : 3 couleurs, 3 morceaux au plus. Une sortie facile ou longue reste d'un seul bloc (aucun km rapide signalé).
  function frise3(s, z, reg) {
    const dec = decoupage(s, z, reg);
    if (!dec) return null;
    const lib = libelleType(s, dec), tot = s.dist * 1000;
    if (lib === "Sortie facile" || lib === "Longue") return { morceaux: [{ cat: "facile", m: tot, mot: lib === "Longue" ? "en sortie longue" : "facile" }], suite: "Exactement ce qu'on attend d'une sortie d'endurance.", dec };
    const segs = dec.segments, iS = segs.findIndex((c) => c.cat === "soutenu");
    if (iS < 0) return { morceaux: [{ cat: "facile", m: tot, mot: "facile" }], suite: "Pas de passage soutenu dans cette sortie.", dec };
    let jS = iS; segs.forEach((c, i) => { if (c.cat === "soutenu") jS = i; });
    const somme = (a) => a.reduce((x, c) => x + c.m, 0);
    const avant = somme(segs.slice(0, iS)), milieu = somme(segs.slice(iS, jS + 1)), apres = somme(segs.slice(jS + 1));
    const m = [];
    if (avant >= 100) m.push({ cat: "calme", m: avant, mot: "d'échauffement" });
    m.push({ cat: "soutenu", m: milieu, mot: "en soutenu" });
    if (apres >= 100) m.push({ cat: "calme", m: apres, mot: "de retour au calme" });
    return { morceaux: m, suite: null, dec };
  }

  // Temps en zones cardio 1 à 5 d'une sortie (cœur fiable seulement).
  function zonesSortie(s, fmax, frepos, reg) {
    if (!fmax || !s.hr || !coeurZonesOk(s, reg)) return null;
    const { secs, defs } = computeHrZoneSeconds(s.hr, fmax, frepos);
    const tot = secs.reduce((a, v) => a + v, 0);
    return tot > 0 ? { secs, defs, tot } : null;
  }
  // Arrondis qui tombent juste (29/10, révision Claude Design 16c : « 13 % annoncé, 12 % affiché ») : on arrondit chaque part
  // au plus fort reste, pour que la somme des chiffres affichés fasse exactement `total` (100 %, ou la durée en minutes).
  function repartir(vals, total) {
    const s = vals.reduce((a, v) => a + (v > 0 ? v : 0), 0);
    if (!(s > 0)) return vals.map(() => 0);
    const brut = vals.map((v) => (v > 0 ? v : 0) / s * total), ent = brut.map(Math.floor);
    let reste = total - ent.reduce((a, v) => a + v, 0);
    brut.map((v, i) => [v - ent[i], i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (reste > 0) { ent[i]++; reste--; } });
    return ent;
  }
  // Les 5 zones d'un temps en secondes : % et minutes arrondis juste, part en zones 1-2.
  function partsZones(secs) {
    const tot = secs.reduce((a, v) => a + v, 0), pcts = repartir(secs, 100), mins = repartir(secs, Math.round(tot / 60));
    return { pcts, mins, facilePct: pcts[0] + pcts[1], soutenuPct: pcts[2] + pcts[3] + pcts[4] };
  }
  // La sortie zone par zone, dans l'ordre : [{ z (0 à 4), dt (s) }]. Un trou entre deux mesures compte au plus
  // `zoneTrouMaxSec` (une pause ne gonfle pas la zone où elle a commencé).
  function zoneCardioDe(hr, defs) { for (let i = 0; i < 4; i++) if (hr <= defs[i].max) return i; return 4; }
  function zonesEnOrdre(s, defs, reg) {
    const r = reg || REGLAGES, pts = mesures(s.hr, "hr").slice().sort((a, b) => a.t - b.t), out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const dt = Math.min(pts[i + 1].t - pts[i].t, r.zoneTrouMaxSec);
      if (dt > 0) out.push({ z: zoneCardioDe(pts[i].hr, defs), dt });
    }
    return out;
  }
  // Le corps de la séance : du premier au dernier passage tenu (≥ `blocMinSec`) en zone `zMin` ou plus ; avant, l'échauffement,
  // après, le retour au calme.
  function corpsDeSeance(seq, zMin, blocMinSec) {
    const blocs = []; let deb = null, sec = 0;
    seq.forEach((p, i) => {
      if (p.z >= zMin) { if (deb == null) { deb = i; sec = 0; } sec += p.dt; }
      else if (deb != null) { if (sec >= blocMinSec) blocs.push([deb, i - 1]); deb = null; }
    });
    if (deb != null && sec >= blocMinSec) blocs.push([deb, seq.length - 1]);
    if (!blocs.length) return null;
    const a = blocs[0][0], b = blocs[blocs.length - 1][1], parZone = [0, 0, 0, 0, 0];
    for (let i = a; i <= b; i++) parZone[seq[i].z] += seq[i].dt;
    const tot = parZone.reduce((x, v) => x + v, 0), avant = seq.slice(0, a).reduce((x, p) => x + p.dt, 0);
    return { parZone, tot, avant };
  }
  // Répétitions d'un fractionné : chaque montée tenue (≥ `fracRepMinSec`) en zones 4-5, séparées par une récupération sous la
  // zone 4 d'au moins `fracRecupMinSec`.
  function repetitions(seq, reg) {
    const r = reg || REGLAGES; let n = 0, haut = 0, recup = 0;   // haut : la montée en cours ; recup : le temps passé dessous depuis
    seq.forEach((p) => {
      if (p.z >= 3) { haut += p.dt; recup = 0; return; }
      recup += p.dt;
      if (haut > 0 && recup >= r.fracRecupMinSec) { if (haut >= r.fracRepMinSec) n++; haut = 0; }
    });
    if (haut >= r.fracRepMinSec) n++;
    return n;
  }
  // Verdict de répartition selon le type de sortie (bilan, détail), règles d'Omar du 31/10 (« la répartition dépend de chaque
  // course ») : facile ou longue, au moins 70 % en zones 1-2 ; tempo, au moins 70 % en zone 3 sans l'échauffement ni le retour
  // au calme ; seuil, après l'échauffement en zones 1-2, plus de temps en zone 4 qu'en zone 3 ; fractionné, au moins 3
  // répétitions nettes en zones 4-5 avec une récupération entre chacune. ton : bon, presque, attention.
  // `tete` : le chiffre en tête du bloc (16c), `mot` : la pastille, `conseil` : l'encadré seul. `s` : la sortie (sa courbe).
  function verdictRepartition(lib, zs, reg, s) {
    const r = reg || REGLAGES, id = r.idealZones[lib];
    if (!id || !zs) return null;
    const pz = partsZones(zs.secs), facile = pz.facilePct, z2max = zs.defs[1].max;
    const MOT = { bon: "bien", presque: "presque", attention: "trop soutenu" };
    const avec = (v, tete, mot) => ({ ...v, court: v.conseil, phrase: v.conseil, mot: mot || MOT[v.ton], tete, pz });
    if (lib === "Sortie facile" || lib === "Longue") {
      const tete = { pct: facile, txt: "en zones 1-2" }, ral = `Ralentis dès ${z2max} bpm.`;
      if (facile >= id.minPct) return avec({ ton: "bon", titre: `Bien : ${facile} % en zones 1-2.`, conseil: `${facile} % en zones 1-2 : une vraie sortie facile.` }, tete);
      if (facile >= id.presquePct) return avec({ ton: "presque", titre: `Presque : ${facile} % en zones 1-2.`, conseil: `Vise ${id.minPct} % en zones 1-2. ${ral}` }, tete);
      return avec({ ton: "attention", titre: `Trop haut pour une sortie facile : ${facile} % en zones 1-2.`, conseil: `Vise ${id.minPct} % en zones 1-2. ${ral}` }, tete);
    }
    const seq = s && s.hr ? zonesEnOrdre(s, zs.defs, r) : [];
    const pct = (x, tot) => (tot > 0 ? Math.round(x / tot * 100) : 0);
    if (lib === "Fractionné") {
      // Une mesure du cœur trop espacée (Garmin par Apple Santé) ne laisse pas voir les répétitions : pas de verdict.
      if (!seq.length || intervalleCoeur(s) > r.fracCoeurMaxSec) return null;
      const n = repetitions(seq, r), tete = { pct: pz.pcts[3] + pz.pcts[4], txt: `en zones 4-5 · ${plur(n, "répétition", "répétitions")}` };
      if (n >= id.repsMin) return avec({ ton: "bon", titre: `Bien : ${n} répétitions en zones 4-5.`, conseil: `${n} répétitions en zones 4-5, avec une récupération entre chacune : un vrai fractionné.` }, tete);
      if (n > 0) return avec({ ton: "presque", titre: `${plur(n, "répétition nette", "répétitions nettes")} en zones 4-5.`, conseil: `Seulement ${plur(n, "répétition nette", "répétitions nettes")} : vise ${id.repsMin} montées en zones 4-5, avec une récupération entre chacune.` }, tete);
      return avec({ ton: "attention", titre: "Ton cœur n'est pas monté en zones 4-5.", conseil: "Ton cœur n'est pas monté en zones 4-5 : allonge ou accélère tes répétitions." }, tete, "pas assez");
    }
    const corps = seq.length ? corpsDeSeance(seq, 2, r.coeurBlocMinSec) : null;
    if (!corps) return avec({ ton: "attention", titre: "Pas de bloc soutenu.", conseil: `Ton cœur n'est pas resté en zone 3 ou plus : pas de vrai bloc ${lib === "Tempo" ? "au tempo" : "au seuil"}.` }, { pct: pz.soutenuPct, txt: "en zones 3-5" }, "pas assez");
    const z3 = pct(corps.parZone[2], corps.tot), z4 = pct(corps.parZone[3], corps.tot);
    if (lib === "Tempo") {
      const tete = { pct: z3, txt: "en zone 3, hors échauffement" };
      if (z3 >= id.minPct) return avec({ ton: "bon", titre: `Bon tempo : ${z3} % en zone 3.`, conseil: `${z3} % en zone 3 hors échauffement et retour au calme : un vrai tempo.` }, tete);
      if (corps.parZone[3] + corps.parZone[4] > corps.parZone[2]) return avec({ ton: "attention", titre: "Trop haut pour un tempo.", conseil: `Surtout au-dessus de la zone 3 : reste sous ${zs.defs[2].max} bpm pour un tempo.` }, tete);
      return avec({ ton: "presque", titre: `Tempo irrégulier : ${z3} % en zone 3.`, conseil: `Vise ${id.minPct} % en zone 3 hors échauffement : tiens ton allure entre ${zs.defs[1].max + 1} et ${zs.defs[2].max} bpm.` }, tete, "presque");
    }
    // Seuil
    const tete = { pct: z4, txt: "en zone 4 sur les blocs" }, echauffe = corps.avant >= r.echauffementMinSec;
    if (corps.parZone[3] > corps.parZone[2] && echauffe) return avec({ ton: "bon", titre: "Bon seuil : surtout en zone 4.", conseil: "Échauffement en facile, puis des blocs surtout en zone 4 : un vrai seuil." }, tete);
    if (corps.parZone[3] > corps.parZone[2]) return avec({ ton: "presque", titre: "Blocs en zone 4, échauffement court.", conseil: "Tes blocs sont bien en zone 4 : prends 10 min d'échauffement en zones 1-2 avant." }, tete, "presque");
    return avec({ ton: "presque", titre: "Plutôt un tempo.", conseil: `Plus de temps en zone 3 qu'en zone 4 : pour un seuil, monte au-dessus de ${zs.defs[2].max} bpm sur les blocs.` }, tete, "presque");
  }
  // Part du temps en zones 1-2 et 3-5 sur une fenêtre de jours (courses au cœur fiable), sortie `exclureId` mise de côté.
  function partZones(sorties, finTs, jours, fmax, frepos, reg, exclureId) {
    if (!fmax) return null;
    const secs = [0, 0, 0, 0, 0]; let n = 0;
    sorties.filter((s) => estCourse(s) && s.id !== exclureId && s.ts <= finTs && s.ts > finTs - jours * JOUR && coeurZonesOk(s, reg)).forEach((s) => {
      computeHrZoneSeconds(s.hr, fmax, frepos).secs.forEach((v, i) => { secs[i] += v; }); n++;
    });
    const tot = secs.reduce((a, v) => a + v, 0);
    return tot > 0 ? { secs, tot, n, facilePct: (secs[0] + secs[1]) / tot * 100, soutenuPct: (secs[2] + secs[3] + secs[4]) / tot * 100 } : null;
  }
  // 1er km et allure moyenne d'une sortie (règle C7 « pars plus lentement »).
  function premierKm(s) {
    if (s.type === "Fractionné" || !s.pace) return null;
    const ks = kmSplits({ paceSeries: s.pace, distanceKm: s.dist, durationSec: s.dur, type: "EF" });
    return ks ? { premier: ks.kms[0], moyenne: ks.avg } : null;
  }
  // Allure moyenne dans chaque zone cardio d'une sortie (retour d'Omar du 29/10 : « l'allure moyenne par zone, celles du dessus ») :
  // pour chaque zone 1 à 5, l'allure tenue pendant que ton cœur y était (cœur décalé de 45 s, comme pour le bilan). Il faut au
  // moins 1 min dans la zone ; sinon null.
  function allureZonesCardio(s, z, defs, reg) {
    const r = reg || REGLAGES, pts = defs ? pointsAllure(s, z, r) : null;
    if (!pts) return null;
    const zc = (hr) => { for (let i = 0; i < defs.length; i++) if (hr <= defs[i].max) return i; return defs.length - 1; };
    const o = [0, 1, 2, 3, 4].map(() => ({ sec: 0, m: 0 }));
    pts.forEach((x) => { if (x.hr != null) { const a = o[zc(x.hr)]; a.sec += x.dt; a.m += x.m; } });
    return o.map((a) => (a.sec >= r.coeurMinSec && a.m > 0 ? Math.round(a.sec / (a.m / 1000)) : null));
  }
  // Allure par km et cœur moyen de chaque km (29/10). Même principe que kmSplits de l'app, mais les arrêts (trou nettement plus
  // long que l'écart habituel entre deux mesures, voir trouMax) ne comptent pas comme du temps de course : la moyenne des km
  // retombe sur l'allure de la sortie. Les km se coupent sur la distance recalée sur celle de la sortie ; le cœur est mesuré entre
  // deux passages au km. Renvoie { kms, partial, avg, fastest, slowest, coeur } (forme de kmSplits) ou null.
  function kmParKm(s, reg) {
    const r = reg || REGLAGES, minKm = typeof KM_SPLIT_MIN_KM !== "undefined" ? KM_SPLIT_MIN_KM : 3;
    if (!s.pace || !(s.dist >= minKm) || !(s.dur > 0)) return null;
    const pc = s.pace.filter((p) => p && p.pace > 0 && p.t >= 0).sort((a, b) => a.t - b.t);
    if (pc.length / s.dur * 60 < 1) return null;
    const cap = trouMax(pc, r), parts = []; let prev = 0;
    pc.forEach((p) => { const dt = p.t - prev; prev = p.t; if (dt > 0 && dt <= cap) parts.push({ t: p.t, dt, d: dt * 1000 / p.pace }); });
    const brut = parts.reduce((a, x) => a + x.d, 0);
    if (!(brut > 0)) return null;
    const ech = s.dist * 1000 / brut;
    if (ech < 0.8 || ech > 1.25) return null;
    const total = s.dist * 1000, pleins = Math.floor(total / 1000 + 1e-9), kms = [], bornes = [parts[0].t - parts[0].dt];
    let d = 0, t = 0, tPassage = 0;
    parts.forEach((x) => {
      const dd = x.d * ech;
      while (kms.length < pleins && d + dd >= 1000 * (kms.length + 1) - 1e-6) {
        const f = (1000 * (kms.length + 1) - d) / dd, tc = t + x.dt * f;
        kms.push(Math.round(tc - tPassage)); tPassage = tc; bornes.push(x.t - x.dt + x.dt * f);
      }
      d += dd; t += x.dt;
    });
    if (kms.length < 2) return null;
    const reste = total - kms.length * 1000;
    const partial = reste >= 100 && t - tPassage > 0 ? { km: Math.round(reste / 10) / 100, pace: Math.round((t - tPassage) / (reste / 1000)) } : null;
    const hr = (s.hr || []).filter((p) => p && p.hr > 0).sort((a, b) => a.t - b.t);
    const moy = (a, b) => { const l = hr.filter((p) => p.t >= a && p.t < b).map((p) => p.hr); return l.length ? Math.round(l.reduce((x, v) => x + v, 0) / l.length) : null; };
    const coeur = hr.length ? kms.map((_, i) => moy(bornes[i], bornes[i + 1])).concat(partial ? [moy(bornes[bornes.length - 1], parts[parts.length - 1].t + 1)] : []) : null;
    return { kms, partial, avg: Math.round(t / s.dist), fastest: kms.indexOf(Math.min(...kms)), slowest: kms.indexOf(Math.max(...kms)), coeur, bornes, fin: parts[parts.length - 1].t };
  }
  // Où tu en étais (en km) à l'instant t de la sortie (26a, axe du cœur en km) : entre deux passages au km de kmParKm, au prorata
  // du temps ; le bout final va jusqu'à sa distance. Avant le départ : 0 ; après l'arrivée : la distance totale.
  function positionKm(ks, t) {
    const b = ks.bornes, n = ks.kms.length;
    if (t <= b[0]) return 0;
    for (let i = 0; i < n; i++) if (t < b[i + 1]) return i + (t - b[i]) / (b[i + 1] - b[i]);
    return ks.partial && ks.fin > b[n] ? n + Math.min(1, (t - b[n]) / (ks.fin - b[n])) * ks.partial.km : n;
  }
  const kmCoeur = (s) => { const k = kmParKm(s); return k ? k.coeur : null; };
  // Allure moyenne dans chaque zone cardio sur une période (Progression › Cœur, 29/10) : toutes tes courses au cœur fiable.
  function allureZonesCardioPeriode(sorties, nowTs, mois, z, defs, reg) {
    const r = reg || REGLAGES;
    if (!defs) return null;
    const zc = (hr) => { for (let i = 0; i < defs.length; i++) if (hr <= defs[i].max) return i; return defs.length - 1; };
    const o = [0, 1, 2, 3, 4].map(() => ({ sec: 0, m: 0 }));
    sorties.filter((s) => estCourse(s) && s.ts <= nowTs && s.ts >= nowTs - mois * MOIS_J * JOUR && coeurFiable(s, r)).forEach((s) => {
      const pts = pointsAllure(s, z, r);
      if (pts) pts.forEach((x) => { if (x.hr != null) { const a = o[zc(x.hr)]; a.sec += x.dt; a.m += x.m; } });
    });
    return o.map((a) => (a.sec >= r.coeurMinSec && a.m > 0 ? Math.round(a.sec / (a.m / 1000)) : null));
  }
  // Ton allure par zone (Progression › Allure) : allure tenue dans chaque zone cardio, mois par mois (médiane des sorties du mois).
  function allureParZoneMois(sorties, nowTs, mois, z, defs, reg) {
    const r = reg || REGLAGES, d = new Date(nowTs), out = [0, 1, 2, 3, 4].map(() => []);
    if (!defs) return out;
    const min = [180, r.effortMinSec[1], r.effortMinSec[2], r.effortMinSec[3], 60];
    for (let i = mois - 1; i >= 0; i--) {
      const deb = new Date(d.getFullYear(), d.getMonth() - i, 1).getTime(), fin = new Date(d.getFullYear(), d.getMonth() - i + 1, 1).getTime();
      const parZone = [0, 1, 2, 3, 4].map(() => []);
      sorties.filter((s) => estCourse(s) && s.ts >= deb && s.ts < fin && s.ts <= nowTs).forEach((s) => {
        const a = allureParEffort(s, z, defs, r);
        if (a) a.forEach((x, k) => { if (x.allure && x.sec >= min[k]) parZone[k].push(x.allure); });
      });
      parZone.forEach((l, k) => { if (l.length) out[k].push({ ts: deb, mois: new Date(deb).getMonth(), v: med(l), n: l.length }); });
    }
    return out;
  }
  // Allure × régularité : ton allure facile les semaines à 2 sorties ou plus, face aux semaines à 1 sortie (12 dernières semaines).
  function allureRegularite(sorties, nowTs, reg) {
    const r = reg || REGLAGES, l = lundi(nowTs), deux = [], une = [];
    for (let i = 0; i < r.croisementSemaines; i++) {
      const deb = l - i * SEM, c = sorties.filter((s) => estCourse(s) && s.ts >= deb && s.ts < deb + SEM && s.ts <= nowTs);
      const fac = c.filter((s) => s.type === "EF").map((s) => s.allure);
      if (fac.length) (c.length >= 2 ? deux : une).push(med(fac));
    }
    const a2 = deux.length ? med(deux) : null, a1 = une.length ? med(une) : null;
    return { deux: a2, une: a1, n2: deux.length, n1: une.length, gain: a2 != null && a1 != null ? Math.round(a1 - a2) : null };
  }
  // Allure × ressenti : sur tes sorties faciles notées, le 1er mois de la période face au dernier (ressenti moyen, allure).
  function allureRessenti(sorties, ressentis, nowTs, mois, reg) {
    const r = reg || REGLAGES, debut = nowTs - mois * MOIS_J * JOUR;
    const notees = sorties.filter((s) => estCourse(s) && s.type === "EF" && s.ts >= debut && s.ts <= nowTs && ressentiDe(s, ressentis) != null);
    if (notees.length < r.ressentisMin) return { n: notees.length, manque: r.ressentisMin - notees.length };
    const cle = (ts) => { const x = new Date(ts); return x.getFullYear() * 12 + x.getMonth(); };
    const parMois = {}; notees.forEach((s) => { (parMois[cle(s.ts)] = parMois[cle(s.ts)] || []).push(s); });
    const k = Object.keys(parMois).map(Number).sort((a, b) => a - b);
    if (k.length < 2) return { n: notees.length, manque: 0, unMois: true };
    const bilan = (l, kk) => ({ mois: kk % 12, ressenti: moyenne(l.map((s) => ressentiDe(s, ressentis))), allure: med(l.map((s) => s.allure)), n: l.length });
    return { n: notees.length, manque: 0, debut: bilan(parMois[k[0]], k[0]), fin: bilan(parMois[k[k.length - 1]], k[k.length - 1]) };
  }
  // Tes sorties faciles : les 6 dernières au cœur fiable et leur part du temps en zones 1-2 (vraiment facile : 70 % ou plus, règle d'Omar du 31/10).
  function sortiesFacilesZones(sorties, nowTs, fmax, frepos, reg, n) {
    const r = reg || REGLAGES;
    if (!fmax) return [];
    return sorties.filter((s) => estCourse(s) && s.type === "EF" && s.ts <= nowTs && coeurZonesOk(s, r)).slice(-(n || 6)).reverse().map((s) => {
      const zs = zonesSortie(s, fmax, frepos, r);
      if (!zs) return null;
      const pct = (zs.secs[0] + zs.secs[1]) / zs.tot * 100;
      return { id: s.id, ts: s.ts, pct, vraiment: pct >= r.idealZones["Sortie facile"].minPct };
    }).filter(Boolean);
  }
  // Courbes V2 : tendance lissée sur 4 semaines glissantes, un point par semaine sur la période. Médiane, comme les valeurs
  // affichées (« tes 4 dernières semaines ») : le bout de la courbe donne le même chiffre que la valeur en grand.
  function lisser(points, debutTs, finTs, jours) {
    const fen = (jours || 28) * JOUR, pts = points.slice().sort((a, b) => a.ts - b.ts), out = [];
    for (let t = finTs; t >= debutTs; t -= SEM) {
      const f = pts.filter((p) => p.ts <= t && p.ts > t - fen);
      if (f.length) out.unshift({ ts: t, v: med(f.map((p) => p.v)) });
    }
    return out;
  }
  // Courbes 11a (révision Claude Design du 29/10) : les points d'une courbe sur `mois` mois.
  // pas "mois" : un point par mois (médiane des mesures du mois) ; le mois en cours = tes 4 dernières semaines, le même chiffre
  // que la valeur en grand. pas "semaine" (1 à 3 mois : un point par mois n'en donnerait qu'un à trois) : un point par semaine,
  // médiane des 4 semaines qui précèdent. Un trou (v null) = rien de mesuré : tronçon en pointillé. La courbe démarre à la
  // première mesure. `fin` (facultatif) remplace la valeur du dernier point (la valeur en grand, null s'il n'y en a pas).
  function serieCourbe(points, nowTs, mois, pas, o) {
    const opt = o || {}, pts = points.filter((p) => p && p.v != null && !Number.isNaN(p.v) && p.ts <= nowTs), fen = 28 * JOUR;
    const medFen = (de, a) => { const l = pts.filter((p) => p.ts > de && p.ts <= a).map((p) => p.v); return l.length >= (opt.min || 1) ? med(l) : null; };
    const out = [];
    if (pas === "mois") {
      const d = new Date(nowTs);
      for (let i = mois - 1; i >= 0; i--) {
        const deb = new Date(d.getFullYear(), d.getMonth() - i, 1).getTime(), fin = new Date(d.getFullYear(), d.getMonth() - i + 1, 1).getTime();
        out.push({ ts: i ? deb : nowTs, mois: new Date(deb).getMonth(), v: i ? medFen(deb - 1, fin - 1) : medFen(nowTs - fen, nowTs) });
      }
    } else {
      for (let k = Math.floor(mois * MOIS_J / 7); k >= 0; k--) { const t = nowTs - k * SEM; out.push({ ts: t, mois: new Date(t).getMonth(), v: medFen(t - fen, t) }); }
    }
    if ("fin" in opt) out[out.length - 1] = { ...out[out.length - 1], v: opt.fin };
    const i0 = out.findIndex((p) => p.v != null);
    return i0 < 0 ? [] : out.slice(i0);
  }
  // Ton niveau (Accueil, 13a du 29/10) : pour chaque effort, l'allure des 4 dernières semaines (celle de niveauActuel), toutes
  // les mesures de l'année (la courbe : un point par semaine), la première et la dernière, et ce qui manque pour une valeur.
  function niveauCourbes(sorties, nowTs, z, defs, reg) {
    const r = reg || REGLAGES, liste = niveauActuel(sorties, nowTs, z, defs, r), rp = repere(sorties, nowTs, r);
    const tous = alluresParEffort(sorties, nowTs, 13, z, defs, r, 3);
    return liste.map((e) => {
      const brut = e.cle === "ef" ? (rp.points || []) : tous.find((x) => x.cle === e.cle).points;
      const pts = brut.filter((p) => p.ts <= nowTs && p.v != null).sort((a, b) => a.ts - b.ts);
      const n4 = pts.filter((p) => p.ts > nowTs - r.effortFenetreJours * JOUR).length;
      const min = e.cle === "ef" ? r.repereMinSorties : e.cle === "frac" ? r.fracMinSorties : r.effortMinSorties;
      // 12/12 (Omar) : les quatre courbes de Ton niveau, de Facile à Fractionné, ont un point par séance classée.
      return { ...e, parSeance: true, points: pts, premiere: pts[0] || null, derniere: pts[pts.length - 1] || null, n4,
        min: e.cle === "ef" ? 2 : e.cle === "frac" ? r.fracMinSorties : r.effortMinSorties,   // par point de courbe (comme repereCourbe et l'« il y a 3 mois »)
        manque: e.maintenant != null ? 0 : e.cle === "ef" && rp.etat === "bientot" ? rp.manque : Math.max(min - n4, 0) };
    });
  }
  // Un effort sur 1, 2 ou 3 mois (4, 8 ou 13 semaines) : retour d'Omar du 29/10 (« le grand chiffre, la moyenne du dernier
  // mois, qui s'actualise si je clique sur 2 mois ; l'allure actuelle est déjà en bout de courbe »).
  // valeur : la valeur du milieu de tes séances de la période (médiane, comme partout : une sortie ratée ne fausse rien ; sur
  // 1 mois, c'est pile le bout de la courbe). n : séances de la période (une séance du 12 sept. compte sur 2 mois, même sans
  // rien depuis). serie : un point par semaine, le dernier = tes 4 dernières semaines quand il y en a. ecart (> 0 : plus vite) :
  // du 1er au dernier point ; tronquee : pas de point tout au début (« depuis le 5 août ») ; nouveau : 1re séance dans la période.
  function niveauSerie(e, nowTs, mois) {
    const k = Math.floor(mois * MOIS_J / 7), debut = nowTs - k * SEM;
    const dans = e.points.filter((p) => p.ts > debut && p.ts <= nowTs);
    if (!dans.length) return { n: 0, valeur: null, serie: [], ecart: null };
    // Seuil (26/11) : un point par séance, à sa date, sans moyenne glissante ; l'écart va de la 1re à la dernière séance.
    if (e.parSeance) {
      const ecart = dans.length >= 2 ? Math.round(dans[0].v) - Math.round(dans[dans.length - 1].v) : null;
      return { n: dans.length, valeur: Math.round(med(dans.map((p) => p.v))), serie: dans.map((p) => ({ ts: p.ts, v: p.v })), ecart, parSeance: true, debut,
        tronquee: dans[0].ts > debut + SEM, nouveau: !!e.premiere && e.premiere.ts > debut, depuisTs: dans[0].ts, derniere: dans[dans.length - 1] };
    }
    const serie = serieCourbe(e.points, nowTs, mois, "semaine", e.maintenant != null ? { fin: e.maintenant, min: e.min || 1 } : { min: e.min || 1 });
    const pleins = serie.filter((p) => p.v != null), ecart = pleins.length >= 2 ? Math.round(pleins[0].v) - Math.round(pleins[pleins.length - 1].v) : null;
    return { n: dans.length, valeur: Math.round(med(dans.map((p) => p.v))), serie, ecart, tronquee: !serie.length || serie[0].ts > debut,
      nouveau: !!e.premiere && e.premiere.ts > debut, depuisTs: dans[0].ts, derniere: dans[dans.length - 1] };
  }
  // Ton niveau actuel (Accueil) : Facile, Tempo, Seuil, Fractionné sur tes 4 dernières semaines, face à il y a 3 mois.
  // 28/10 (question d'Omar « pourquoi 7'12 ici et 7'09 dans Progression ? ») : le Facile est « Ton allure facile » de la
  // Progression (allure de tes sorties faciles ramenée à un même cœur, décision Q2 du Challenge), le même chiffre partout.
  function niveauActuel(sorties, nowTs, z, defs, reg) {
    const liste = alluresParEffort(sorties, nowTs, 3, z, defs, reg, 3), rp = repere(sorties, nowTs, reg);
    return liste.map((e) => (e.cle !== "ef" ? e : rp.etat !== "valeur" ? { ...e, maintenant: null, avant: null, ecart: null, n: 0 }
      : { ...e, maintenant: rp.valeur, avant: rp.ecart != null ? rp.valeur + rp.ecart : null, ecart: rp.ecart, n: rp.n, aCoeurEgal: rp.modeCoeur }));
  }
  // Ton niveau en une phrase (Accueil, moment B) : le progrès le plus net des 4 allures, sinon ce qui tient.
  function niveauPhrase(liste, mois, reg) {
    const r = reg || REGLAGES, NOM = { ef: "Ton allure facile", tempo: "Ton tempo", seuil: "Ton seuil", frac: "Ton fractionné" };
    const avec = liste.filter((e) => e.maintenant != null && e.ecart != null);
    const best = avec.filter((e) => e.ecart >= r.repereEcartMinSec).sort((a, b) => b.ecart - a.ecart)[0];
    if (best) return `${NOM[best.cle]} progresse : ${best.ecart} s plus vite en ${mois} mois.`;
    if (avec.length && avec.every((e) => Math.abs(e.ecart) < r.repereEcartMinSec)) return `Ton niveau tient : stable sur ${mois} mois.`;
    if (avec.length) return `Pas de progrès net sur ${mois} mois : c'est la régularité qui fera la différence.`;
    return "Tes allures des 4 dernières semaines : ton point de départ.";
  }

  // Ton cap : l'objectif principal de l'app, en une ligne.
  function cap(profil) {
    const p = profil && profil.goals && profil.goals.principal;
    if (!p || !p.objectifPrincipal) return null;
    if (p.objectifPrincipal === "Préparer une course") {
      const dist = RACE_LABELS[p.distanceCourse] || p.distanceCourse || "une course";
      return `${dist}${p.dateCible ? ` le ${isoToFr(p.dateCible)}` : ""}`;
    }
    return p.objectifPrincipal === "Améliorer mon allure" ? "améliorer ton allure" : p.objectifPrincipal.charAt(0).toLowerCase() + p.objectifPrincipal.slice(1);
  }
  function fcMaxEffective(profil, sorties) {
    if (profil && profil.max_hr) return { valeur: Number(profil.max_hr), source: "renseignée dans ton profil" };
    if (profil && profil.age) return { valeur: 220 - Number(profil.age), source: `estimée d'après ton âge (220 − ${profil.age})` };
    const pics = sorties.map((s) => s.fcMax).filter(Boolean);
    return pics.length ? { valeur: Math.max(...pics), source: "la plus haute mesurée en course" } : null;
  }

  return { versSortie, estCourse, coeurFiable, ressentiDe, ressentiMot, zonesAllure, zoneDe, zonesLibelles, pointsAllure, decoupage, libelleType,
    passages, zoneDominante, habitude, verdict, conseil, evolution, ressentiFaceMesure, lundi, semaine, serie, repere, repereCourbe,
    allureParEffort, alluresParEffort, sortiesParSemaine, typesSur, mois, semainesParType, zonesCardioPeriode, indicateurDansLeTemps, derive, cadence, coeurMoyen, volumeParMois, regularite,
    records, cap, fcMaxEffective, moyenne, med, kmTxt, allureTxt, TITRES, ZONE_A,
    // V2
    nomCourt, passageDominant, recordsBattus, ressentiCran, EFFORT_DE, frise3, zonesSortie, verdictRepartition, partZones, premierKm,
    allureParZoneMois, allureRegularite, allureRessenti, sortiesFacilesZones, lisser, niveauPhrase, niveauActuel, kmCoeur, kmParKm, allureZonesCardio, allureZonesCardioPeriode, JOUR, SEM, MOIS_J,
    // Révisions du 29/10
    repartir, partsZones, serieCourbe, niveauCourbes, niveauSerie, coeurMoyenOk, coeurZonesOk, allureDetaillee, intervalleCoeur, detailMontre, commeGarmin,
    // Révisions du 2 nov.
    positionKm,
    // Retours d'Omar du 26/11 et du 22/12
    sansDoublons, allureWorkMontre, intervallesMontre, efficiences };
})();
