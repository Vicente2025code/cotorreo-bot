// Cierres y horarios especiales (feriados, fiestas).
//
// Hasta el 1-ene-2027 el bot solo conocía el horario por día de la semana. El
// 31-dic-2026 a las 7:47 p.m. le dijo a un cliente que la Plaza abría hasta las
// 10, cuando había cerrado a las 6. Acá viven las excepciones por FECHA.
//
// Para agregar un cierre se edita data/horarios_especiales.json:
//   día cerrado:     { "fecha": "AAAA-MM-DD", "cerrado": true, "negocios": [...] }
//   cierre temprano: { "fecha": "AAAA-MM-DD", "cierra": "18:00", "negocios": [...] }
//   "saludo" es opcional. Las fechas son de Costa Rica.
//
// Una entrada mal escrita se ignora y se registra: nunca tumba el bot.

const PLAZA = "Plaza Cotorreo";
const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio",
  "agosto", "setiembre", "octubre", "noviembre", "diciembre"];
const DIA_MS = 24 * 3600 * 1000;

// Costa Rica es UTC-6 todo el año, sin horario de verano.
function partesCR(ahora) {
  const d = new Date(ahora.getTime() - 6 * 3600 * 1000);
  return {
    fecha: d.toISOString().slice(0, 10),
    dow: d.getUTCDay(),
    hora: d.getUTCHours() + d.getUTCMinutes() / 60
  };
}

function etiquetaFecha(fecha) {
  const d = new Date(`${fecha}T12:00:00Z`);
  return `${DIAS[d.getUTCDay()]} ${d.getUTCDate()} de ${MESES[d.getUTCMonth()]}`;
}

function etiquetaHora(h) {
  const hh = Math.floor(h);
  const mm = String(Math.round((h - hh) * 60)).padStart(2, "0");
  return `${hh % 12 === 0 ? 12 : hh % 12}:${mm} ${hh < 12 ? "am" : "pm"}`;
}

function listaDe(negocios) {
  return negocios.length < 2 ? negocios.join("") :
    `${negocios.slice(0, -1).join(", ")} y ${negocios[negocios.length - 1]}`;
}

// Horario normal de la Plaza por día de la semana.
function horarioBase(dow) {
  if (dow === 0) return { openHour: 9, closeHour: 22 };              // domingo
  if (dow >= 1 && dow <= 4) return { openHour: 11, closeHour: 22 };  // lunes a jueves
  return { openHour: 11, closeHour: 24 };                            // viernes y sábado
}

function validar(lista, avisar = () => {}) {
  if (!Array.isArray(lista)) { avisar("la lista no es un arreglo"); return []; }
  const vistas = new Set();
  return lista.filter((e) => {
    const f = e && e.fecha;
    const fechaOk = typeof f === "string" && /^\d{4}-\d{2}-\d{2}$/.test(f) &&
      !Number.isNaN(Date.parse(`${f}T12:00:00Z`)) &&
      new Date(`${f}T12:00:00Z`).toISOString().slice(0, 10) === f;
    const tipoOk = e && (e.cerrado === true) !== /^([01]\d|2[0-3]):[0-5]\d$/.test(e.cierra || "");
    const negociosOk = e && Array.isArray(e.negocios) && e.negocios.length > 0;
    if (!fechaOk || !tipoOk || !negociosOk || vistas.has(f)) {
      avisar(`entrada ignorada: ${JSON.stringify(e)}`);
      return false;
    }
    vistas.add(f);
    return true;
  });
}

function crearHorario(listaCruda, avisar) {
  const porFecha = new Map(validar(listaCruda, avisar).map((e) => [e.fecha, e]));
  const aplicaPlaza = (e) => Boolean(e) && e.negocios.includes(PLAZA);

  // Horario de la Plaza en una fecha, ya con la excepción. null = no abre.
  function plazaEn(fecha) {
    const base = horarioBase(new Date(`${fecha}T12:00:00Z`).getUTCDay());
    const e = porFecha.get(fecha);
    if (!aplicaPlaza(e)) return base;
    if (e.cerrado) return null;
    const [h, m] = e.cierra.split(":").map(Number);
    return { openHour: base.openHour, closeHour: h + m / 60 };
  }

  function estadoPlaza(ahora = new Date()) {
    const { fecha, dow, hora } = partesCR(ahora);
    const h = plazaEn(fecha);
    if (!h) return { isOpen: false, ...horarioBase(dow), dow, cerradoTodoElDia: true };
    return { isOpen: hora >= h.openHour && hora < h.closeHour, ...h, dow, cerradoTodoElDia: false };
  }

  function masDias(fecha, n) {
    return new Date(Date.parse(`${fecha}T12:00:00Z`) + n * DIA_MS).toISOString().slice(0, 10);
  }

  // "hoy a las 11:00 am" · "mañana a las 11:00 am" · "el sábado 2 de enero a las…"
  function proximaApertura(ahora = new Date()) {
    const { fecha, hora } = partesCR(ahora);
    for (let i = 0; i <= 14; i++) {
      const f = masDias(fecha, i);
      const h = plazaEn(f);
      if (!h || (i === 0 && hora >= h.openHour)) continue;
      const cuando = i === 0 ? "hoy" : i === 1 ? "mañana" : `el ${etiquetaFecha(f)}`;
      return `${cuando} a las ${etiquetaHora(h.openHour)}`;
    }
    return "";
  }

  function textoDe(e, esHoy) {
    const dia = `${esHoy ? "Hoy " : "El "}${etiquetaFecha(e.fecha)}`;
    const donde = listaDe(e.negocios);
    if (!e.cerrado) {
      const [h, m] = e.cierra.split(":").map(Number);
      return `⏰ *${dia} cerramos a las ${etiquetaHora(h + m / 60)}* en ${donde}.`;
    }
    let vuelta = masDias(e.fecha, 1);
    while (porFecha.get(vuelta)?.cerrado) vuelta = masDias(vuelta, 1);
    const normal = porFecha.has(vuelta) ? "" : " en horario normal";
    return `⏰ *${dia} estamos cerrados* en ${donde}.\n` +
      `Volvemos el ${etiquetaFecha(vuelta)}${normal}.`;
  }

  function avisoDeHoy(ahora = new Date()) {
    const e = porFecha.get(partesCR(ahora).fecha);
    return e ? textoDe(e, true) + (e.saludo ? ` ${e.saludo}` : "") : "";
  }

  // Hoy y los próximos 7 días, para la IA y para las pantallas de horario.
  function avisosProximos(ahora = new Date()) {
    const { fecha } = partesCR(ahora);
    const out = [];
    for (let i = 0; i <= 7; i++) {
      const e = porFecha.get(masDias(fecha, i));
      if (e) out.push(textoDe(e, i === 0));
    }
    return out;
  }

  // Respuesta fija cuando preguntan por el horario en una fecha especial. Va en
  // código y no en la IA para que no dependa de que el modelo obedezca.
  // Devuelve "" si el mensaje no es de horario o no hay nada especial.
  function respuestaPara(texto, ahora = new Date()) {
    const t = String(texto || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const { fecha } = partesCR(ahora);
    const hoy = porFecha.get(fecha);
    const deHorario = /\b(abiert[oa]s?|abren|abre|abriran|abrir|abrieron|cierran|cierra|cerrad[oa]s?|cerraran|horarios?|atienden|trabajan)\b/.test(t);

    if (/\bmanana\b/.test(t) && !/\b(hoy|en la manana|por la manana)\b/.test(t)) {
      const man = porFecha.get(masDias(fecha, 1));
      if (man && deHorario) return textoDe(man, false);
    }
    if (hoy && (deHorario || (hoy.cerrado && /\bhoy\b/.test(t)))) return avisoDeHoy(ahora);
    return "";
  }

  return { estadoPlaza, proximaApertura, avisoDeHoy, avisosProximos, respuestaPara };
}

function cargar() {
  const avisar = (m) => console.log("⚠️ horarios_especiales:", m);
  try {
    return crearHorario(require("../data/horarios_especiales.json"), avisar);
  } catch (e) {
    avisar(`no se pudo leer (${e.message}); sigo con el horario normal`);
    return crearHorario([], avisar);
  }
}

module.exports = { crearHorario, horarioEspecial: cargar() };
