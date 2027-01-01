// ================================
// DEPENDENCIAS
// ================================
const express = require("express");
const fs = require("fs");
const { Redis } = require("@upstash/redis");
const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});
const HANDOFF_FILE = "./handoff_state.json";

const bodyParser = require("body-parser");
const fetch = global.fetch || require("node-fetch");
const { getSimpleAIReply } = require("./services/aiFallbackService");
const { crearBuscador } = require("./services/catalogoBuscador");
const { detectarCanal, esWhatsApp, etiquetaCanal } = require("./services/canalDetector");
const { preguntaPorRollos2x1, requiereHumano } = require("./services/intencionMensaje");
// Leer lo que el cliente toco en un boton: ver services/leerBoton.js. Va ACA
// arriba y no junto a normalizeWatiPayload: tests/test_bcg_local.js evalua por
// texto el bloque de helpers de index.js, y un require() en medio de ese bloque
// se resuelve contra tests/ y revienta.
const { idDeBoton } = require("./services/leerBoton");
// Reconocer el eco de los mensajes interactivos del propio bot: ver
// services/ecoDelBot.js. Sin esto el menu principal activaba un handoff falso.
const ecoDelBot = require("./services/ecoDelBot");
// Cierres y horarios por fecha: ver services/horarioEspecial.js.
const { horarioEspecial } = require("./services/horarioEspecial");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(bodyParser.urlencoded({ extended: false }));



// ================================
// ESTADO GLOBAL POR USUARIO
// ================================
const userState = {};
const processedMessages = {};
const userCart = {};
const userMeta = {};
const userProfile = {};
const userReservations = {};
const userReservationDraft = {};
const userHandoff = {};

// ================================
// MODO DEMO (para portafolio embebido)
// Las sesiones con prefijo "demo:" NO envían a WATI — capturan en buffer
// y devuelven al cliente web. Mismo flujo conversacional que el bot real,
// pero sin contactar WhatsApp ni Redis para handoff.
// ================================
const demoSessions = {}; // sessionId -> { buffer: [], updatedAt: timestamp }

function isDemoSession(id) {
  return typeof id === "string" && id.startsWith("demo:");
}

function pushDemoReply(sessionId, msg) {
  if (!demoSessions[sessionId]) {
    demoSessions[sessionId] = { buffer: [], updatedAt: Date.now() };
  }
  demoSessions[sessionId].buffer.push(msg);
  demoSessions[sessionId].updatedAt = Date.now();
}

function drainDemoBuffer(sessionId) {
  const s = demoSessions[sessionId];
  if (!s) return [];
  const out = s.buffer;
  s.buffer = [];
  s.updatedAt = Date.now();
  return out;
}

// Limpieza de sesiones demo viejas (>30 min sin actividad)
setInterval(() => {
  const now = Date.now();
  const MAX_AGE = 30 * 60 * 1000;
  for (const id of Object.keys(demoSessions)) {
    if (now - demoSessions[id].updatedAt > MAX_AGE) {
      delete demoSessions[id];
      delete userState[id];
      delete userCart[id];
      delete userMeta[id];
      delete userProfile[id];
      delete userReservations[id];
      delete userReservationDraft[id];
      delete userHandoff[id];
    }
  }
}, 5 * 60 * 1000);

async function loadHandoffState() {
  try {
    const data = await redis.get("handoff_state");
    if (data) {
      Object.assign(userHandoff, data);
    }
  } catch (e) {
    console.log("Error cargando handoff state:", e.message);
  }
}

async function saveHandoffState() {
  try {
    // Filtrar sesiones demo — no las persistimos en Redis (son volátiles)
    const realOnly = {};
    for (const k of Object.keys(userHandoff)) {
      if (!isDemoSession(k)) realOnly[k] = userHandoff[k];
    }
    await redis.set("handoff_state", JSON.stringify(realOnly));
  } catch (e) {
    console.log("Error guardando handoff state:", e.message);
  }
}

// ================================
// LOGGING ESTRUCTURADO (F1.2)
// Emite JSON-line a stdout para que cualquier colector (Railway, n8n, etc.)
// pueda agregarlos. Eventos clave:
//   - message_received      → cada mensaje entrante con su estado actual
//   - ai_fallback_triggered → cuando el LLM toma control (debe ser raro)
//   - handoff_triggered     → cuando un humano se hace cargo
//   - reservation_link_sent → interceptor de reservas disparó
//   - state_transition      → cambio de estado relevante (entrada a flujos críticos)
// ================================
function logEvent(event, payload = {}) {
  try {
    const safePayload = { ...payload };
    if (safePayload.from && typeof safePayload.from === "string") {
      safePayload.from = safePayload.from.slice(-4); // últimos 4 dígitos para privacidad
    }
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...safePayload
    }));
  } catch (err) {
    console.log("logEvent_failed", event, err?.message);
  }
}

// ================================
// TEXTOS (FÁCILES DE EDITAR)
// ================================
const MENU_PRINCIPAL_TEXT = `
👋 ¡Bienvenido a *Grupo Cotorreo*!
¿Qué te late hacer hoy? Escribí el número 👇

1️⃣ 🍽️ Comer en Plaza Cotorreo
2️⃣ 🎾 Jugar pádel en Alpadel
3️⃣ 👤 Hablar con un asesor
`;

const PLAZA_MENU_TEXT = `
🏢 *Plaza Cotorreo*
¿En qué te podemos ayudar hoy? 😊

1️⃣ 🍽️ Menú y realizar pedido
2️⃣ 🎉 Promociones
3️⃣ ⏰ Horarios
4️⃣ 📍 Ubicación
5️⃣ 📅 Reservas
6️⃣ 🎈 Paquetes para fiestas

9️⃣ Volver al menú anterior
0️⃣ Volver al menú principal
`;

const ALPADEL_MENU_TEXT = `
🎾 *Alpadel*
¿Qué te gustaría hacer hoy? 😊

1️⃣ 💰 Precios
2️⃣ ✅ Reservar cancha
3️⃣ 🎾 Clases
4️⃣ 🎉 Promociones
5️⃣ 🎈 Paquetes para fiestas

9️⃣ Volver al menú anterior
0️⃣ Volver al menú principal
`;

const ASESOR_TEXT = `
👤 ¡Estamos para ayudarte! Un asesor te atenderá en un momento.
Si prefieres, también puedes llamarnos:

📞 Llamadas: 63038030
💬 WhatsApp: https://wa.me/50683436583

9️⃣ Volver al menú anterior
0️⃣ Volver al menú principal
`;

const HANDOFF_MESSAGE = `👋 ¡Listo!

Ya estás en manos de nuestro equipo 💚

Te contestan por acá en breve. Si es urgente, también podés llamar al 6303 8030.`;

// Ventana en la que el bot se queda callado tras entrar un humano.
// 15 min resultó corto: el 10-ago Vicente atendió un chat con huecos de
// 5-6 min entre respuestas y el bot despertaba a media conversación.
// Configurable vía env var sin redeploy.
const HANDOFF_DURATION_MS = (Number(process.env.HANDOFF_DURATION_MIN) || 30) * 60 * 1000;

// SLA que se le pide al staff en la alerta. Deliberadamente MÁS CORTO que la
// ventana de silencio: el bot aguanta 30 min, pero al equipo se le pide 15.
// Si fueran iguales, el bot volvería a hablar justo cuando vence el plazo.
const STAFF_SLA_MS = (Number(process.env.STAFF_SLA_MIN) || 15) * 60 * 1000;

function getUserProfile(from) {
  if (!userProfile[from]) {
    userProfile[from] = { name: null };
  }
  return userProfile[from];
}

function isGlobalCommand(text) {
  return ["menu", "menú", "inicio", "hola", "0", "9", "asesor", "carrito", "reservas"].includes(text);
}

function getNamePrompt() {
  return "👋 ¡Hola! Bienvenido a Grupo Cotorreo\n\nPara darte una atención más rápida y personalizada,\n¿me compartís tu nombre, por favor? 😊";
}

function getUserHandoff(from) {
  if (!userHandoff[from]) {
    userHandoff[from] = {
      active: false,
      until: 0,
      notified: false
    };
  }
  return userHandoff[from];
}

function clearUserHandoff(from) {
  const handoff = getUserHandoff(from);
  handoff.active = false;
  handoff.until = 0;
  handoff.notified = false;
  handoff.acusado = false;   // la proxima ventana vuelve a acusar recibo una vez
  saveHandoffState();
}

function isHandoffActive(from) {
  const handoff = getUserHandoff(from);
  if (!handoff.active) return false;
  if (handoff.until && Date.now() > handoff.until) {
    clearUserHandoff(from);
    return false;
  }
  return true;
}

function routeMessage(messageText, hasHumanHandoff, hasActiveFlow, matchedFlowIntent) {
  if (hasHumanHandoff) return { route: "human" };
  if (hasActiveFlow && matchedFlowIntent) return { route: "flow" };
  if (matchedFlowIntent) return { route: "flow" };
  return { route: "candidate_for_ai" };
}

function hasActiveUserFlow(state, profile) {
  if (!profile?.name) return true;
  if (state === "MENU_PRINCIPAL") return false;
  // Estados donde el bot espera respuesta específica del usuario.
  // Incluye estados de navegación de menú: cualquier número escrito
  // ahí debe ir al handler de estado, nunca al fallback de IA.
  const strictStates = [
    "ASK_NAME",
    "RESERVA_NOMBRE",
    "RESERVA_TIPO",
    "RESERVA_DURACION",
    "RESERVA_PERSONAS",
    "RESERVA_FECHA",
    "RESERVA_HORA",
    "RESERVA_TELEFONO",
    "RESERVA_CONFIRMAR",
    "ORDER_DELIVERY",
    "ORDER_PAYMENT",
    "CHECKOUT",
    "VIEW_CART",
    "CART_ACTION",
    "PLAZA_MENU",
    "PLAZA_MENU_CATEGORIES",
    "PLAZA_PROMOCIONES",
    "PLAZA_HORARIOS",
    "PLAZA_UBICACION",
    "PLAZA_PAQUETES",
    "FIESTA_FLUJO",
    "ALPADEL_MENU",
    "ASESOR",
    "VIEW_RESERVATIONS"
  ];
  if (state && typeof state === "string" && state.startsWith("CAT_")) return true;
  return strictStates.includes(state);
}

function matchesCurrentFlowIntent(text) {
  const normalizedText = (text || "")
    .trim()
    .toLowerCase()
    .replace(/[¡!¿?]/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (!normalizedText) return false;

  // Acepta cualquier número de 1 o 2 dígitos. Los handlers de estado deciden
  // si ese número aplica a su menú actual. Si no aplica, repiten el menú,
  // pero ya nunca cae al fallback de IA por escribir "10" u "11".
  return /^(\d{1,2}|menu|menú|pedido|orden|reservar|reserva|asesor|plaza|alpadel|carrito|reservas|hola|inicio)$/.test(normalizedText);
}

function containsBlockedAIIntent(text) {
  const normalizedText = (text || "")
    .trim()
    .toLowerCase()
    .replace(/[¡!¿?]/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  // F1.6 — Sólo bloqueamos intentos que requieren handoff humano directo.
  // "reservar"/"reserva" ahora SÍ van a la IA (que redirige al link de la app
  // y no aluciña sobre disponibilidad). El interceptor de palabras clave de
  // reservas igual sigue actuando antes para mandar el deep-link con teléfono.
  return [
    "hablar con una persona",
    "quiero hablar con una persona",
    "hablar con alguien",
    "quiero hablar con alguien",
    "quiero hablar con un asesor"
  ].some((intent) => normalizedText.includes(intent));
}

// Horarios Plaza Cotorreo (zona Costa Rica)
//   Lun-Jue: 11:00 - 22:00
//   Vie-Sab: 11:00 - 24:00 (medianoche)
//   Dom:     09:00 - 22:00
// Las excepciones por fecha están en data/horarios_especiales.json.
function getPlazaSchedule() {
  return horarioEspecial.estadoPlaza();
}

function getClosedNotice() {
  if (getPlazaSchedule().isOpen) return "";
  const cierre = horarioEspecial.avisoDeHoy() ||
    `⏰ *Plaza Cotorreo está cerrado ahora.* Abrimos ${horarioEspecial.proximaApertura()}.`;
  return `${cierre}\nMientras tanto, te dejo el menú para que vayás viendo 👇\n\n`;
}

// Cola para las pantallas de horario: cierres de hoy y de los próximos 7 días.
function getHorarioEspecialCola() {
  const avisos = horarioEspecial.avisosProximos();
  return avisos.length ? `\n\n${avisos.join("\n\n")}` : "";
}

// F1.3 — Promo del día. Calculada en código (no en prompt LLM) para evitar
// alucinaciones. Fuente: system prompt del aiFallbackService + sección
// "PROMOCIONES" del README operativo.
function getPromoDelDia() {
  const dow = getPlazaSchedule().dow; // 0=domingo … 6=sábado
  // Copy de marketing: voseo CR, beneficio claro, gancho emocional.
  // Se ven arriba del menú principal cuando Plaza está abierta.
  const dia = PROMOS_POR_DIA[dow];
  if (!dia) return "";
  // Versión combinada: la que se muestra en el menú principal y la que va
  // como contexto a la IA. Junta comida y pádel cuando el día tiene las dos.
  return [dia.comida, dia.padel].filter(Boolean).join("  ·  ");
}

// Promos separadas por tipo. Antes era un solo texto por día, lo que impedía
// mostrarle al que viene a reservar cancha la promo que le toca. Un día puede
// tener promo de comida, de pádel, o las dos.
const PROMOS_POR_DIA = {
  0: {
    padel: "🌅 *Domingo de familia*: cancha de pádel ₡6.000 todo el día en Alpadel + *Desayuno + Pádel* a ₡20.000 (1h cancha, 4 desayunos y palas, 8am–12md). Mañana o tarde, vení sin apuro 💛",
    comida: "🍳 *Desayuno + Pádel* a ₡20.000: 1h de cancha, 4 desayunos, palas y bolas (8am–12md) 💛"
  },
  1: {
    comida: "🌮 *Lunes al pastor*: pedís 4 tacos y *te llevás 8*. Trompo, piña y limón — la cura para empezar la semana 💪"
  },
  2: {
    comida: "🍣 *Martes sushiero*: rollo + rollo gratis. Pedís 1 y *te llevás 2* — perfecto para vos y un cómplice 🤝 (aplica en 6 rollos: escribí *cuáles sushis* y te digo en cuáles)"
  },
  3: {
    comida: "🥩 *Miércoles de birria*: 2x1 en quesabirrias. Pedís 5, *te llevás 10*, con consomé bien caliente para hundir 🔥"
  },
  4: {
    comida: "🍔 *Jueves burger*: 3x2 en hamburguesas. Pedís 2, *llegan 3 a la mesa*. La excusa perfecta para llamar al trío 👊"
  },
  // El Glow Pádel de los viernes se descontinuó (confirmado por Vicente el
  // 17-nov-2026). Sin promo de pádel el viernes, getPromoPara cae a la de
  // comida: al que reserva cancha le sale el Baldazo, que es lo correcto.
  5: {
    comida: "🍺 *Baldazo Nacional*: 6 cervezas a ₡6.000 para arrancar el finde frío ❄️"
  },
  6: {
    comida: "🌃 *Sábado sin reglas*: cocina abierta hasta medianoche. Vení a comer, quedate a tomar — menú completo, birra fría, y el ambiente que sabés 🍻"
  }
};

// Devuelve la promo que le toca a este cliente según lo que vino a hacer.
// Si el día no tiene promo del tipo pedido, cae a la otra: al que reserva
// cancha un martes le sirve saber que hay 2x1 de sushi — es justo el cruce
// de negocio que queremos (juegan y no comen).
function getPromoPara(tipo) {
  const dow = getPlazaSchedule().dow;
  const dia = PROMOS_POR_DIA[dow];
  if (!dia) return "";
  const otro = tipo === "padel" ? "comida" : "padel";

  // Pausa 2x1 sushi hasta 15-sep-2026 23:59 CR (16-sep 05:59 UTC).
  // Si hoy es martes durante la ventana, no soltamos el "Martes sushiero"
  // al final de las respuestas — decimos que regresa el 22.
  const PAUSA_SUSHI_HASTA = new Date("2026-09-16T05:59:00Z").getTime();
  if (dow === 2 && Date.now() < PAUSA_SUSHI_HASTA) {
    if (tipo === "comida") {
      return "🍣 *Esta semana el 2x1 de sushi le da descanso.* Regresa el martes 22 en Kumo 🙌";
    }
    // Si pidió padel un martes, mostrale otra promo — no la de sushi.
    return dia[tipo] || "";
  }

  return dia[tipo] || dia[otro] || "";
}

// ¿Ya le mostramos hoy la promo de este tipo a este cliente?
// Regla: UNA vez por día por tipo. Repetirla en cada mensaje la convierte en
// ruido y la gente deja de leerla. `nx` sólo escribe si la clave no existía,
// así que el primer llamado del día devuelve true y los demás false.
async function marcarPromoMostrada(from, tipo) {
  try {
    const hoy = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Costa_Rica" });
    const puesta = await redis.set(`promo_shown:${from}:${tipo}:${hoy}`, "1", { nx: true, ex: 86400 });
    return Boolean(puesta);
  } catch (e) {
    // Si Redis falla preferimos NO mostrarla: mejor perder una impresión que
    // spamear al cliente en cada mensaje.
    console.log("promo shown flag error:", e.message);
    return false;
  }
}

// Cola para pegar al final de una respuesta. Va al final a propósito:
// primero se le resuelve lo que pidió, después se le ofrece.
async function getPromoCola(from, tipo) {
  if (!getPlazaSchedule().isOpen) return "";
  const promo = getPromoPara(tipo);
  if (!promo) return "";
  const primeraVezHoy = await marcarPromoMostrada(from, tipo);
  if (!primeraVezHoy) return "";
  return `\n\n━━━━━━\n🎉 *Aprovechá hoy:* ${promo}`;
}

function getPromoNotice() {
  // Solo mostrar si Plaza está abierto. Si está cerrado, el aviso de cerrado
  // ya tiene la atención — no queremos saturar al cliente con info simultánea.
  if (!getPlazaSchedule().isOpen) return "";
  const promo = getPromoDelDia();
  if (!promo) return "";
  return `🎉 *Hoy:* ${promo}\n\n`;
}

// Rolls que entran en el 2x1 de los martes. Lista CERRADA dada por Vicente
// (26-ago-2026). NO todos los rolls del menú aplican: quedan fuera Rib Eye
// Teriyaki, Salmon Lovers y Crazy Roll. Si se agrega un roll nuevo al menú,
// hay que decidir a mano si entra acá — nunca asumir que sí.
const SUSHIS_2X1 = [
  "California Roll",
  "Tico Roll",
  "Tico Especial Roll",
  "Camarón Roll",
  "Caterpillar Roll",
  "Pollo Teriyaki Roll"
];

// ¿Este platillo del menú aplica al 2x1? Los nombres del catálogo traen
// sufijo ("California Roll (10 pzas)"), por eso comparamos por prefijo.
function aplicaSushi2x1(nombrePlatillo) {
  const n = String(nombrePlatillo || "").trim();
  return SUSHIS_2X1.some((roll) => n.startsWith(roll));
}

// Respuesta canónica cuando preguntan cuáles sushis entran en el 2x1.
// Se usa en el interceptor, en el submenú de sushi y como contexto de la IA,
// para que las tres vías digan exactamente lo mismo.
// Rollos que ANTES entraban al 2x1 y ahora no. Se nombran explícitamente:
// la gente venía acostumbrada a que aplicaba en todos, así que decir "los
// demás no aplican" los deja adivinando y el reclamo cae en caja. Mejor que
// lo lean acá con nombre y apellido.
const SUSHIS_FUERA_2X1 = [
  "Rib Eye Teriyaki Roll",
  "Salmon Lovers Roll",
  "Crazy Roll"
];

function getSushi2x1Text() {
  let reply = "🍣 *2x1 en sushi — todos los martes*\n";
  // "del mismo" va pegado a la promesa a propósito: si se deja para el final,
  // el cliente ya leyó "te llevás 2" y asumió que podía combinar rollos.
  reply += "Pedís 1 rollo y te llevás 2 *del mismo*. El segundo va por la casa.\n\n";
  reply += "*Ahora aplica en estos 6 rollos:*\n";
  SUSHIS_2X1.forEach((roll) => {
    reply += `• ${roll}\n`;
  });
  reply += `\nYa no entran en el 2x1: ${SUSHIS_FUERA_2X1.join(", ")}. `;
  reply += "Los seguís pidiendo del menú al precio de siempre.\n\n";
  reply += "Válido solo los martes, en Plaza Cotorreo y Cotorreo Taquería.";
  return reply;
}

// F1.11 — Buscador de platillos en código. La búsqueda del menú dejó de ser
// trabajo del modelo: ver services/catalogoBuscador.js para el porqué.
// Se arma a demanda porque PLAZA_MENU_CATEGORIES se declara más abajo.
let _buscadorPlatillos = null;
function platillos() {
  if (!_buscadorPlatillos) _buscadorPlatillos = crearBuscador(PLAZA_MENU_CATEGORIES);
  return _buscadorPlatillos;
}


function getMenuPrincipalText(name) {
  const notice = getClosedNotice() || getPromoNotice();
  if (!name) return notice + MENU_PRINCIPAL_TEXT;
  return notice + MENU_PRINCIPAL_TEXT.replace(
    "¡Bienvenido a *Grupo Cotorreo*!",
    `¡Hola ${name}! Bienvenido/a a *Grupo Cotorreo*`
  );
}

// F1.4 — Render del menú principal con botones interactivos nativos de WhatsApp.
// Intenta primero el endpoint de Interactive Buttons. Si WATI rechaza (tier
// no lo soporta, número no válido, etc.), cae al menú de texto tradicional
// para no romper la experiencia del cliente.
const MENU_PRINCIPAL_BUTTONS = [
  { id: "1", text: "🍽️ Comer en Plaza" },
  { id: "2", text: "🎾 Jugar pádel" },
  { id: "3", text: "👤 Hablar asesor" }
];

/**
 * Traduce el texto de una etiqueta de botón a su id ("🎾 Jugar pádel" → "2").
 * WATI a veces entrega el toque como texto plano en vez de como buttonReply;
 * sin esto el bot no lo entendía y no contestaba nada.
 * Devuelve null si el texto no es una etiqueta de botón conocida.
 */
function textoDeBotonAId(txt) {
  const n = String(txt || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")      // se van los emojis
    .replace(/\s+/g, " ")
    .trim();
  if (!n) return null;
  for (const b of MENU_PRINCIPAL_BUTTONS) {
    const etiqueta = b.text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9 ]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (n === etiqueta) return b.id;
  }
  return null;
}

async function sendMenuPrincipal(to, name) {
  const notice = getClosedNotice() || getPromoNotice();
  const saludo = name
    ? `¡Hola ${name}! Bienvenido/a a *Grupo Cotorreo*.`
    : "¡Bienvenido a *Grupo Cotorreo*!";
  const body = (notice + saludo + "\n\n¿Qué te late hacer hoy?").trim();

  const ok = await sendWatiButtonsMessage(to, {
    header: "🏢 Grupo Cotorreo",
    body,
    buttons: MENU_PRINCIPAL_BUTTONS
  });

  if (ok) {
    logEvent("menu_principal_sent", { to, mode: "interactive_buttons" });
    return;
  }

  // Fallback: texto tradicional con números (todos los handlers ya saben procesar)
  logEvent("menu_principal_sent", { to, mode: "text_fallback" });
  await sendWatiMessage(to, getMenuPrincipalText(name));
}

function getUserReservation(from) {
  return userReservations[from] || null;
}

function getReservationDraft(from) {
  if (!userReservationDraft[from]) {
    userReservationDraft[from] = {
      location: null,
      name: null,
      kindLabel: null,
      kindExample: null,
      type: null,
      people: null,
      date: null,
      time: null,
      phone: null,
      origin: null
    };
  }
  return userReservationDraft[from];
}

function clearReservationDraft(from) {
  delete userReservationDraft[from];
}

function startReservation(from, location, kindLabel, kindExample, origin) {
  const draft = getReservationDraft(from);
  draft.location = location;
  draft.name = null;
  draft.kindLabel = kindLabel;
  draft.kindExample = kindExample;
  draft.type = null;
  draft.people = null;
  draft.date = null;
  draft.time = null;
  draft.phone = null;
  draft.origin = origin;
  return draft;
}

function getReservationSummary(reservation) {
  let reply = `Lugar elegido: ${reservation.location}\n`;
  if (reservation.id) reply += `Número de reserva: ${reservation.id}\n`;
  reply += `Nombre: ${reservation.name || ""}\n`;
  reply += `${reservation.kindLabel}: ${reservation.type}\n`;
  if (reservation.duration) reply += `Duración: ${reservation.duration}\n`;
  reply += `Personas: ${reservation.people}\n`;
  reply += `Fecha: ${reservation.date}\n`;
  reply += `Hora: ${reservation.time}\n`;
  reply += `Teléfono: ${reservation.phone}`;
  return reply;
}

function getReservationDetailsText(reservation) {
  if (!reservation) {
    return "Aún no tienes reservas registradas. ¿Te ayudamos a reservar? ✨\n\n9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal";
  }
  let reply = "Resumen de tu última reserva 📌\n\n";
  reply += `${getReservationSummary(reservation)}\n\n`;
  reply += "9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal";
  return reply;
}

function getReservationExitText(from, profile) {
  const draft = getReservationDraft(from);
  const origin = draft.origin;
  clearReservationDraft(from);

  if (origin === "PLAZA_MENU") {
    userState[from] = "PLAZA_MENU";
    return PLAZA_MENU_TEXT;
  }
  if (origin === "ALPADEL_MENU") {
    userState[from] = "ALPADEL_MENU";
    return ALPADEL_MENU_TEXT;
  }

  userState[from] = "MENU_PRINCIPAL";
  return getMenuPrincipalText(profile.name);
}

// ================================
// MENU Y CARRITO
// ================================
const PLAZA_MENU_LINK = "https://linktr.ee/elcotorreocr";
const PLAYTOMIC_LINK = "https://playtomic.com/clubs/alpadel-club";
const SINPE_NUMBER = "63038030";

// App de reservas (cotorreo-app en Render). Soporta deep-link via query params:
//   ?tipo=alpadel|cotorreo  → preselecciona el form
//   ?tel=506XXXXXXXX        → pre-llena teléfono y avanza directo al form
// El bot construye el link con ambos para que el cliente entre directo al lugar correcto.
const RESERVAS_APP_URL = "https://cotorreo-app.onrender.com/cliente.html";

function buildReservasLink(tipo, fromPhone) {
  const params = new URLSearchParams();
  if (tipo) params.set("tipo", tipo);
  const tel = (fromPhone || "").replace(/[^0-9]/g, "");
  if (tel.length >= 8) params.set("tel", tel);
  const qs = params.toString();
  return qs ? `${RESERVAS_APP_URL}?${qs}` : RESERVAS_APP_URL;
}

// (Categorías: las dejé idénticas a lo que pegaste)
const PLAZA_MENU_CATEGORIES = [
  { key: "CAT_ENTRADAS", label: "Entradas", number: 1, items: [
    { name: "Guacamole", price: 5900 },
    { name: "Caldosa", price: 1700 },
    { name: "Ceviche de chicharrón", price: 4200 },
    { name: "Patacones", price: 3700 },
    { name: "Papa pollo crujiente", price: 3100 },
    { name: "Papa birria", price: 3100 },
    { name: "Surtida mar y tierra", price: 12900 },
    { name: "Surtida botanera", price: 11500 },
    { name: "Molcajete", price: 12500 }
  ]},
  { key: "CAT_BURGERS_PARRILLADAS", label: "Burgers y Parrilladas", number: 2, items: [
    { name: "Supreme Matt Burger", price: 5900 },
    { name: "BBQ Burger", price: 5900 },
    { name: "Chicken Burger", price: 4600 },
    { name: "Birria Burger", price: 5600 },
    { name: "Parrillada Arrachera", price: 13500 },
    { name: "Parrillada Lomo de res", price: 6200 }
  ]},
  { key: "CAT_ANTOJITOS", label: "Antojitos Mexicanos", number: 3, items: [
    { name: "Esquite", price: 3100 },
    { name: "Nachos Pollo", price: 3900 },
    { name: "Nachos Birria", price: 4500 },
    { name: "Nachos Pastor", price: 4500 },
    { name: "Nachos Mixto", price: 4500 },
    { name: "Burrito Pollo Crispy", price: 4200 },
    { name: "Burrito Pollo Teriyaki", price: 4200 },
    { name: "Burrito Birria", price: 4700 },
    { name: "Burrito Pastor", price: 4500 },
    { name: "Quesadilla Pollo", price: 2900 },
    { name: "Quesadilla Birria", price: 4300 },
    { name: "Quesadilla Pastor", price: 4300 },
    { name: "Chilaquiles enchipotlados Pollo", price: 5000 },
    { name: "Chilaquiles enchipotlados Pastor", price: 5500 },
    { name: "Chifrimex", price: 4500 }
  ]},
  { key: "CAT_TACOS", label: "Tacos Mexicanos", number: 4, items: [
    { name: "Pastor", price: 4000 },
    { name: "Vegetarianos", price: 4000 },
    { name: "Lomito", price: 4900 },
    { name: "Pollo", price: 4000 },
    { name: "Tacos ticos fusión", price: 4700 },
    { name: "Camarón", price: 5700 },
    { name: "Quesabirrias", price: 5000 }
  ]},
  { key: "CAT_CEVICHES", label: "Ceviches y Mariscos", number: 5, items: [
    { name: "Ceviche tico", price: 2900 },
    { name: "Ceviche peruano", price: 3900 },
    { name: "Ceviche de camarón Cotorreo", price: 5500 },
    { name: "Filete de pescado", price: 4600 },
    { name: "Camarones empanizados", price: 4900 },
    { name: "Salmón a la plancha", price: 9500 },
    { name: "Fajitas mar y tierra", price: 6900 }
  ]},
  { key: "CAT_SABORES", label: "Sabores a lo tico", number: 6, items: [
    { name: "Cordon bleu", price: 4500 },
    { name: "Chicharrones", price: 4500 },
    { name: "Chifrijo", price: 4500 },
    { name: "Fajitas lomo jalapeño", price: 4700 }
  ]},
  { key: "CAT_SOPAS", label: "Sopas y Caldos", number: 7, items: [
    { name: "Ramen tonkotsu", price: 5500 },
    { name: "Ramen birria", price: 5300 },
    { name: "Sopa Azteca Pollo", price: 4300 },
    { name: "Sopa Azteca Birria", price: 5200 },
    { name: "Consomé de pollo", price: 4300 }
  ]},
  { key: "CAT_ARROCES", label: "Arroces y Pastas", number: 8, items: [
    { name: "Arroz con camarones", price: 5500 },
    { name: "Arroz con pollo", price: 4900 },
    { name: "Arroz cantonés", price: 4900 },
    { name: "Pasta enchipotlada Lomo", price: 5900 },
    { name: "Pasta enchipotlada Pollo", price: 5200 },
    { name: "Pasta enchipotlada Camarón", price: 6500 },
    { name: "Pasta morrón Lomo", price: 5900 },
    { name: "Pasta morrón Pollo", price: 5100 },
    { name: "Pasta morrón Camarón", price: 6500 },
    { name: "Pasta a la bolognesa", price: 3500 }
  ]},
  { key: "CAT_SUSHI_CRUDO", label: "Sushi Crudo", number: 10, items: [
    { name: "Caterpillar Roll (10 pzas)", price: 5100 },
    { name: "Salmon Lovers Roll (10 pzas)", price: 5900 }
  ]},
  { key: "CAT_MENU_EJECUTIVO", label: "Menú Ejecutivo", number: 11, items: [
    { name: "Ejecutivo KUMO", price: 3800 },
    { name: "Ejecutivo FISHERS", price: 3800 },
    { name: "Ejecutivo COTORREO", price: 3800 },
    { name: "Ejecutivo PITS", price: 3800 }
  ]},
  { key: "CAT_SUSHI_COCIDO", label: "Sushi Cocido", number: 12, items: [
    { name: "California Roll (10 pzas)", price: 3000 },
    { name: "Camarón Roll (10 pzas)", price: 4000 },
    { name: "Pollo Teriyaki Roll (10 pzas)", price: 5500 },
    { name: "Tico Roll (10 pzas)", price: 3500 },
    { name: "Tico Especial Roll (10 pzas)", price: 4000 },
    { name: "Rib Eye Teriyaki Roll (10 pzas)", price: 4900 },
    { name: "Crazy Roll (10 pzas)", price: 5900 }
  ]},
  { key: "CAT_ASIAN", label: "Asian Streetfood", number: 13, items: [
    { name: "Duo coreano", price: 5000 },
    { name: "Teppanyaki Pollo", price: 4750 },
    { name: "Teppanyaki Res", price: 5500 },
    { name: "Teriyaki Pollo", price: 4800 },
    { name: "Teriyaki Res", price: 5500 },
    { name: "Corn Dogs", price: 2500 }
  ]},
  { key: "CAT_PIZZAS", label: "Pizzas", number: 14, items: [
    { name: "Jamón y queso Familiar", price: 7900 },
    { name: "Jamón y queso Personal", price: 4500 },
    { name: "Pepperoni Familiar", price: 9500 },
    { name: "Pepperoni Personal", price: 5300 },
    { name: "Birria Familiar", price: 9500 },
    { name: "Birria Personal", price: 5300 },
    { name: "Pastor Familiar", price: 7500 },
    { name: "Pastor Personal", price: 5300 },
    { name: "Margarita Familiar", price: 6500 },
    { name: "Margarita Personal", price: 4500 },
    { name: "Hawaiana Familiar", price: 8500 },
    { name: "Hawaiana Personal", price: 5300 },
    { name: "Suprema Familiar", price: 10500 },
    { name: "Suprema Personal", price: 6500 },
    { name: "BBQ pollo Familiar", price: 8500 },
    { name: "BBQ pollo Personal", price: 4500 },
    { name: "BBQ chicharrón Familiar", price: 9000 },
    { name: "BBQ chicharrón Personal", price: 4900 },
    { name: "Nacho de carne Familiar", price: 9000 },
    { name: "Nacho de carne Personal", price: 4900 }
  ]},
  { key: "CAT_ENSALADAS", label: "Ensaladas, Pitas y Poke", number: 15, items: [
    { name: "Cotorreo verde bowl Pollo", price: 4900 },
    { name: "Cotorreo verde bowl Res", price: 5200 },
    { name: "Poke bowl Salmón shoyu", price: 5700 },
    { name: "Poke bowl Pollo teriyaki", price: 5100 },
    { name: "Pita Pollo", price: 4300 },
    { name: "Pita Pastor", price: 4600 },
    { name: "Pita Camarón", price: 4900 },
    { name: "Brusheta Pollo", price: 4600 },
    { name: "Brusheta Res", price: 5200 },
    { name: "Brusheta Aguacate fresco", price: 3300 }
  ]},
  { key: "CAT_INFANTIL", label: "Menú Infantil", number: 16, items: [
    { name: "Dedos de pollo", price: 3900 },
    { name: "Dedos de pescado", price: 3900 },
    { name: "Salchipapas", price: 2900 },
    { name: "Pasta a la mantequilla", price: 2900 },
    { name: "Hamburguesa con queso", price: 4300 },
    { name: "Flautas de jamón con queso", price: 2900 }
  ]}
];

function getUserCart(from) {
  if (!userCart[from]) userCart[from] = [];
  return userCart[from];
}

function getUserMeta(from) {
  if (!userMeta[from]) {
    userMeta[from] = {
      lastCategory: null,
      orderDelivery: null,
      orderPayment: null,
      orderFlowOrigin: null
    };
  }
  return userMeta[from];
}

function formatCRC(amount) {
  return "₡" + amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function getNumberEmoji(value) {
  const special = {
    10: "🔟",
    11: "1️⃣1️⃣",
    12: "1️⃣2️⃣",
    13: "1️⃣3️⃣",
    14: "1️⃣4️⃣",
    15: "1️⃣5️⃣",
    16: "1️⃣6️⃣",
    17: "1️⃣7️⃣",
    18: "1️⃣8️⃣",
    19: "1️⃣9️⃣",
    20: "2️⃣0️⃣"
  };
  if (special[value]) return special[value];

  const digits = value.toString().split("");
  const map = {
    "0": "0️⃣","1": "1️⃣","2": "2️⃣","3": "3️⃣","4": "4️⃣",
    "5": "5️⃣","6": "6️⃣","7": "7️⃣","8": "8️⃣","9": "9️⃣"
  };
  return digits.map((d) => map[d] || d).join("");
}

function getItemDisplayNumber(index) {
  const base = index + 1;
  return base >= 9 ? base + 1 : base;
}

function getItemIndexFromChoice(choice) {
  if (choice >= 10) return choice - 2;
  return choice - 1;
}

function getPlazaCategoriesText() {
  let reply = "¡Con gusto! 👇 Aquí tienes nuestro menú completo para que elijas con calma:\n";
  reply += PLAZA_MENU_LINK + "\n\n";
  reply += "¿Se te antoja algo rico hoy? 😋 Tenemos opciones para todos los gustos.\n";
  reply += "Elige tu categoría favorita y arma tu pedido en segundos:\n\n";

  PLAZA_MENU_CATEGORIES.forEach((category) => {
    const emojiNumber = getNumberEmoji(category.number);
    const emojiByLabel = {
      Entradas: "🥑",
      "Burgers y Parrilladas": "🍔",
      "Antojitos Mexicanos": "🌮",
      "Tacos Mexicanos": "🌮",
      "Ceviches y Mariscos": "🐟",
      "Sabores a lo tico": "🇨🇷",
      "Sopas y Caldos": "🍲",
      "Arroces y Pastas": "🍝",
      "Sushi Crudo": "🍣",
      "Menú Ejecutivo": "🍽️",
      "Sushi Cocido": "🍣",
      "Asian Streetfood": "🥢",
      Pizzas: "🍕",
      "Ensaladas, Pitas y Poke": "🥗",
      "Menú Infantil": "👧🧒"
    };
    const emoji = emojiByLabel[category.label] || "🍽️";
    reply += `${emojiNumber} ${emoji} ${category.label}\n`;
  });

  reply += "\n9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal";
  return reply;
}

function getCategoryByKey(key) {
  return PLAZA_MENU_CATEGORIES.find((c) => c.key === key);
}

function getCategoryText(categoryKey, hasCartItems) {
  const category = getCategoryByKey(categoryKey);
  if (!category) return getPlazaCategoriesText();

  let reply = `🍽️ ${category.label}\nElige tu favorito y armamos tu pedido en segundos:\n\n`;
  let hayAlgun2x1 = false;
  category.items.forEach((item, index) => {
    const emojiNumber = getNumberEmoji(getItemDisplayNumber(index));
    // Marcamos los rollos del 2x1 en la propia lista: es donde el cliente
    // está decidiendo, y evita que pida uno que no aplica y reclame después.
    const marca = aplicaSushi2x1(item.name) ? " 🎉" : "";
    if (marca) hayAlgun2x1 = true;
    reply += `${emojiNumber} ${item.name} - ${formatCRC(item.price)}${marca}\n`;
  });

  if (hayAlgun2x1) {
    reply += "\n🎉 = entra en el *2x1 de los martes* (pedís 1, te llevás 2).\n";
  }

  reply += "\n👉 Para agregar al carrito, escribe el número del platillo.\n";
  if (hasCartItems) reply += "🛒 Escribe 'carrito' para revisar tu carrito.\n";
  reply += "9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal";
  return reply;
}

function addItemToCart(cart, item) {
  const existing = cart.find((e) => e.name === item.name);
  if (existing) {
    existing.quantity += 1;
    return existing;
  }
  const entry = { name: item.name, price: item.price, quantity: 1 };
  cart.push(entry);
  return entry;
}

function getCartText(cart) {
  if (!cart.length) {
    return "Tu carrito está vacío por ahora. ¿Quieres ver el menú? 😋\n\n9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal";
  }

  let reply = "🛒 Tu carrito, listo para ti:\n\n";
  let total = 0;
  cart.forEach((item, index) => {
    const subtotal = item.price * item.quantity;
    total += subtotal;
    reply += `${index + 1}. ${item.name} x${item.quantity} - ${formatCRC(subtotal)}\n`;
  });

  reply += `\nTotal: ${formatCRC(total)}\n`;
  reply += "⚠️ El costo mencionado no incluye Express y empaque.\n\n";
  reply += "1 ✅ Confirmar y pagar\n";
  reply += "2 🧹 Vaciar carrito\n";
  reply += "9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal";
  return reply;
}

function getCheckoutText(from, cart) {
  if (!cart.length) return getCartText(cart);

  let total = 0;
  const summaryLines = [];
  cart.forEach((item) => {
    const subtotal = item.price * item.quantity;
    total += subtotal;
    summaryLines.push(`✅ ${item.name} x${item.quantity} - ${formatCRC(subtotal)}`);
  });

  const meta = getUserMeta(from);
  const delivery = meta?.orderDelivery ? `\n🚚 Entrega: ${meta.orderDelivery}` : "";
  const payment  = meta?.orderPayment  ? `\n💰 Pago: ${meta.orderPayment}` : "";

  let reply = "¿Listo para confirmar tu pedido? 🙌\n\n";
  reply += "🧾 Detalle de tu pedido:\n";
  reply += summaryLines.join("\n") + "\n\n";
  reply += `💳 Total: ${formatCRC(total)}${delivery}${payment}\n`;
  reply += "⚠️ El costo mencionado no incluye Express y empaque.\n\n";
  reply += "1 ✅ Confirmar pedido\n";
  reply += "2 🛒 Volver al carrito\n";
  reply += "9 Volver al menú anterior\n";
  reply += "0 Volver al menú principal";
  return reply;
}

// ================================
// ENVIO MENSAJES WATI
// ================================
// ================================
// ALERTAS AL STAFF + VIGILANTE DE ESPERA
// ================================
// Declarados ACÁ ARRIBA, antes de sendWatiMessage, a propósito: sendWatiMessage
// usa `vigilante`, y si el const viviera más abajo quedaría una zona muerta
// (TDZ) que reventaría con ReferenceError el día que algo mande un mensaje
// durante el arranque del módulo, en vez de fallar suave.
//
// Default de destinatarios: Liliana (admin operativa, WhatsApp activo, validado
// en WATI por uso previo en n8n). Se agregan más por HANDOFF_ALERT_NUMBERS
// (CSV) sin redeploy.
//
// 🔴 CORREGIDO el 24-nov-2026. Acá decía que el 50663038030 (operativo
// Cotorreo) "sirve para llamadas y SINPE, no tiene WhatsApp", por un
// "validWhatsAppNumber: false" de una prueba vieja. Es FALSO y ese comentario
// casi mata la alerta al piso. Comprobado contra la API de WATI: el contacto
// existe como "Cotorreo Plaza" y recibió 10 notificaciones entre el 21 y el
// 23-nov-2026, las 10 en estado READ — o sea que llegan Y alguien las lee.
// En el getContacts ese campo viene en null (sin probar), no en false.
// A quien le toca cada alerta: ver services/rutaAlertas.js, donde esta el
// porque y la prueba. Dos grupos, "fiestas" y "operacion", y la lista vieja
// como red de seguridad.
// A qué grupo le toca cada nivel del vigilante. Lo que no esté acá cae en
// "operacion", que es el comportamiento que había antes del 24-nov-2026.
const GRUPO_POR_NIVEL = { rapido: "piso" };

const RUTA = require("./services/rutaAlertas").construir(process.env);
const HANDOFF_ALERT_NUMBERS = RUTA.base;
const destinatarios = RUTA.destinatarios;
const TODO_EL_STAFF = RUTA.todoElStaff;

if (!HANDOFF_ALERT_NUMBERS.length) {
  console.log("🚨 HANDOFF_ALERT_NUMBERS quedó VACÍO: ninguna alerta al staff va a llegar.");
}
// Se recorren los grupos en vez de nombrarlos: esta línea es el ÚNICO lugar
// donde se ve si una variable de ruteo cargó. El 25-nov-2026 decía
// "fiestas: 3 · operación: 2" con el grupo "piso" ya en el código, así que el
// log no permitía comprobar que ALERTA_PISO_NUMEROS hubiera tomado.
console.log("📣 alertas ·", Object.entries(RUTA.grupos)
  .map(([g, l]) => `${g}: ${l.length || "(usa la lista vieja)"}`).join(" · "),
  "· staff excluido del vigilante:", TODO_EL_STAFF.length);

// Vigilante de espera — ver services/vigilanteEspera.js.
// Nace del caso Luisa (6-nov-2026): pidió un paquete para 25 niños, un humano
// le preguntó dos cosas, ella contestó en un minuto y nadie volvió en 66 horas.
// A las 24 h WhatsApp cerró la ventana y hubo que mandarle plantilla para poder
// escribirle. ~₡87.500.
//
// No le consulta NADA a WATI: el bot ya recibe los mensajes entrantes y los
// sessionMessageSent, así que el reloj se lleva solo en Redis.
const {
  crearVigilante,
  textoAlerta: textoAlertaEspera,
  textoAlertaCanal,
  textoParaVigilante,
} = require("./services/vigilanteEspera");

const vigilante = crearVigilante({
  redis,
  // El staff no se alerta a sí mismo: las alertas llegan a estos números.
  excluidos: TODO_EL_STAFF,
  registrar: (ev, payload) => logEvent(ev, payload),
});

async function sendWatiMessage(to, message) {
  // Modo demo: capturar en buffer en lugar de mandar a WATI
  if (isDemoSession(to)) {
    const safeMessage = (message === undefined || message === null) ? "" : String(message);
    const trimmed = safeMessage.trim();
    if (trimmed.length) {
      pushDemoReply(to, { type: "text", text: trimmed });
    }
    return;
  }

  const token = process.env.WATI_TOKEN;          // SOLO el token (sin "Bearer")
  const baseEndpoint = process.env.WATI_ENDPOINT; // Ej: https://live-mt-server.wati.io
  const tenantId = "1085608";

  // Validaciones duras
  if (!token) {
    console.log("⚠️ WATI_TOKEN no configurado. No se enviará mensaje.");
    return;
  }
  if (!baseEndpoint) {
    console.log("⚠️ WATI_ENDPOINT no configurado. No se enviará mensaje.");
    return;
  }

  // Normalizar número: deja solo dígitos (ej: 50663038030)
  const whatsappNumber = String(to).replace(/\D/g, "");

  // Mensaje seguro (evita undefined / vacío)
  const safeMessage = (message === undefined || message === null) ? "" : String(message);
  const trimmed = safeMessage.trim();
  const finalMessage = trimmed.length ? trimmed : "👋 Hola! ¿En qué te puedo ayudar?";

  // ✅ Endpoint correcto: incluye tenantId y whatsappNumber
  const endpoint = `${baseEndpoint}/${tenantId}/api/v1/sendSessionMessage/${whatsappNumber}`;

const payload = new URLSearchParams({
    messageText: finalMessage,
    channelPhoneNumber: "50683436583",
  });


  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: payload.toString(),
    });

    const text = await response.text();

    console.log("📨 WATI status:", response.status);
    console.log("📨 WATI response:", text);

    // Guardar el TEXTO exacto que envió el bot (SET Redis, TTL 60s).
    // En el webhook sessionMessageSent, comparamos el texto entrante:
    //  - Si el texto es miembro del set → eco del bot → NO activar handoff
    //  - Si el texto NO es miembro → humano escribió a mano → activar handoff
    // Zero falsos positivos: solo se calla el bot cuando entra un humano real.
    try {
      const normText = normalizeMsgText(finalMessage);
      if (normText) {
        await redis.sadd(`bot_sent_texts:${whatsappNumber}`, normText);
        await redis.expire(`bot_sent_texts:${whatsappNumber}`, 60);
      }
    } catch (_) {}

    // Apagar el reloj del vigilante — pero solo si el cliente quedó ATENDIDO.
    //
    // Solo si WATI aceptó el envío: si falló, el cliente sigue esperando.
    //
    // Y solo si NO hay handoff activo. Esa condición es la clave: cuando el
    // cliente escribe "asesor", el bot le contesta "un asesor te atenderá en un
    // momento" y activa el handoff. Ese mensaje NO lo atendió — un humano
    // todavía le debe respuesta. Si se apagara el reloj ahí, el escenario que
    // originó todo esto ("pidió asesor y nadie vino") quedaría sin cubrir: ni
    // aviso a los 20 min ni urgente a las 20 h. Lo mismo vale para el menú, el
    // pedido del nombre y el fallback: la casa escribió, pero no atendió.
    if (response.ok && !isHandoffActive(to)) {
      vigilante.limpiarEspera(to, Date.now()).catch(() => {});
    }
  } catch (err) {
    console.log("❌ Error enviando a WATI:", err?.message || err);
  }
}

// Normaliza el texto para comparar bot vs humano sin ser sensible a
// espacios extras, saltos de línea, o mayúsculas.
function normalizeMsgText(s) {
  if (!s) return "";
  return String(s).replace(/\s+/g, " ").trim().slice(0, 500);
}

// ================================
// ENVIO DE IMAGEN VIA WATI sendSessionFile
// Descarga la URL publica y la sube como multipart a WATI con caption.
// Si falla por algun motivo, hace fallback a texto plano con caption + URL.
// ================================
async function sendWatiImage(to, imageUrl, caption = "") {
  if (isDemoSession(to)) {
    if (caption) pushDemoReply(to, { type: "text", text: String(caption) });
    pushDemoReply(to, { type: "image", url: imageUrl });
    return;
  }

  const token = process.env.WATI_TOKEN;
  const baseEndpoint = process.env.WATI_ENDPOINT;
  const tenantId = "1085608";
  if (!token || !baseEndpoint) {
    console.log("⚠️ WATI config faltante, fallback a texto.");
    if (caption) await sendWatiMessage(to, caption + "\n\n📸 " + imageUrl);
    return;
  }

  const whatsappNumber = String(to).replace(/\D/g, "");

  try {
    // 1) descargar la imagen del host publico
    const imgResp = await fetch(imageUrl);
    if (!imgResp.ok) throw new Error(`fetch imagen status ${imgResp.status}`);
    const imgBuffer = Buffer.from(await imgResp.arrayBuffer());
    const filename = (imageUrl.split("/").pop() || "imagen.jpg").split("?")[0];

    // 2) armar multipart con FormData global (Node 18+)
    const formData = new FormData();
    const blob = new Blob([imgBuffer], { type: "image/jpeg" });
    formData.append("file", blob, filename);
    if (caption) formData.append("caption", String(caption));

    // 3) POST a WATI sendSessionFile
    const endpoint = `${baseEndpoint}/${tenantId}/api/v1/sendSessionFile/${whatsappNumber}`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });
    const txt = await response.text();
    console.log("📨 WATI image status:", response.status, "resp:", txt.slice(0, 200));
    if (response.status >= 400) throw new Error(`WATI status ${response.status}`);

    // Guardar el caption (o marca de imagen) en el set — ver sendWatiMessage
    try {
      const normText = normalizeMsgText(caption) || "[imagen]";
      await redis.sadd(`bot_sent_texts:${whatsappNumber}`, normText);
      await redis.expire(`bot_sent_texts:${whatsappNumber}`, 60);
    } catch (_) {}
  } catch (e) {
    console.log("❌ Error enviando imagen WATI, fallback a texto:", e?.message);
    if (caption) {
      try {
        await sendWatiMessage(to, caption + "\n\n📸 Ver imagen: " + imageUrl);
      } catch (_) {}
    }
  }
}

// ================================
// ENVÍO DE TEMPLATE MESSAGE WATI
// Usa el endpoint /sendTemplateMessage (no /sendSessionMessage) para
// poder iniciar conversación fuera de la ventana de 24h.
// El template debe estar aprobado por Meta vía WATI panel.
// ================================
async function sendWatiTemplate(to, templateName, paramValues = []) {
  // Modo demo: representar el template como texto plano en el chat
  if (isDemoSession(to)) {
    pushDemoReply(to, {
      type: "template",
      templateName: String(templateName || ""),
      text: `📄 *Plantilla:* ${templateName}\n${paramValues.map((v, i) => `  ${i + 1}. ${v}`).join("\n")}`
    });
    return true;
  }

  const token = process.env.WATI_TOKEN;
  const baseEndpoint = process.env.WATI_ENDPOINT;
  const tenantId = "1085608";

  if (!token || !baseEndpoint) {
    console.log("⚠️ WATI no configurado, no se envía template");
    return;
  }

  const whatsappNumber = String(to).replace(/\D/g, "");
  const endpoint = `${baseEndpoint}/${tenantId}/api/v1/sendTemplateMessage?whatsappNumber=${whatsappNumber}`;

  // WATI espera parameters como array de { name, value }
  const parameters = paramValues.map((value, idx) => ({
    name: String(idx + 1),
    value: String(value)
  }));

  const body = {
    template_name: templateName,
    broadcast_name: `${templateName}_${Date.now()}`,
    parameters
  };

  // Timeout duro: sin esto, si WATI se queda colgado el fetch espera para
  // siempre y la corrida del vigilante nunca termina (y con el candado, ninguna
  // corrida posterior arranca). 15 s es de sobra para esta API.
  const corta = new AbortController();
  const reloj = setTimeout(() => corta.abort(), 15000);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body),
      signal: corta.signal
    });
    const text = await response.text();
    console.log(`📨 WATI template "${templateName}" status:`, response.status);
    if (response.status >= 400) {
      console.log("📨 WATI template error:", text);
      return false;
    }

    // WATI devuelve 200 con result:false cuando rechaza el envío (número sin
    // WhatsApp, plantilla mal, fuera de ventana). Un 200 no alcanza: hay que
    // mirar el cuerpo, o se reporta como enviada una alerta que nunca llegó.
    try {
      const data = JSON.parse(text);
      if (data && data.result === false) {
        console.log("📨 WATI template rechazado:", text.slice(0, 300));
        return false;
      }
    } catch (_) { /* respuesta no-JSON con 200: se da por buena */ }

    return true;
  } catch (err) {
    const motivo = err?.name === "AbortError" ? "timeout de 15 s" : (err?.message || err);
    console.log("❌ Error enviando template:", motivo);
    return false;
  } finally {
    clearTimeout(reloj);
  }
}

// ================================
// ENVÍO DE INTERACTIVE BUTTONS MESSAGE (F1.4)
// Hasta 3 botones tocables nativos de WhatsApp. Cliente toca → WATI manda
// al webhook un mensaje con el text del botón (que mapeamos al id).
// Retorna true si se envió OK, false si falló (para que el caller use fallback).
// ================================
async function sendWatiButtonsMessage(to, { header, body, footer, buttons }) {
  // Modo demo: capturar la estructura completa de botones para renderizar en el chat web
  if (isDemoSession(to)) {
    pushDemoReply(to, {
      type: "buttons",
      header: header || "",
      body: body || "",
      footer: footer || "",
      buttons: (buttons || []).map(b => ({
        id: b.id || b.text,
        text: b.text || b.title || b.label || String(b)
      }))
    });
    return true; // simular éxito
  }

  const token = process.env.WATI_TOKEN;
  const baseEndpoint = process.env.WATI_ENDPOINT;
  const tenantId = "1085608";

  if (!token || !baseEndpoint) {
    console.log("⚠️ WATI no configurado, no se envía interactive");
    return false;
  }
  if (!buttons || buttons.length === 0 || buttons.length > 3) {
    console.log("⚠️ Interactive buttons: cantidad inválida (deben ser 1-3)");
    return false;
  }

  const whatsappNumber = String(to).replace(/\D/g, "");
  const endpoint = `${baseEndpoint}/${tenantId}/api/v1/sendInteractiveButtonsMessage?whatsappNumber=${whatsappNumber}`;

  const payload = {
    header: { type: "Text", text: String(header || "").slice(0, 60) },
    body: String(body || "").slice(0, 1024),
    footer: footer ? String(footer).slice(0, 60) : undefined,
    buttons: buttons.map(b => ({
      id: String(b.id),
      text: String(b.text).slice(0, 20)
    }))
  };

  // Registrar el cuerpo ANTES de enviar, para reconocer el eco que WATI va a
  // devolver por webhook. Si no, el bot lee su propio menu como "un humano
  // contesto", se calla 24 h y el cliente queda hablandole a una pared: el
  // 24-nov-2026 le paso a la audiologa Deylin Mena y a "Johel" el mismo dia.
  //
  // Va antes del fetch y no despues como en sendWatiMessage: el eco llego 318
  // ms despues del envio y la carrera es real. Registrar temprano solo puede
  // dejar una entrada huerfana de 60 s si el envio falla, que no hace dano.
  //
  // El cuerpo se compara por "contiene", NO por igualdad: WATI ecoa el mensaje
  // renderizado (encabezado + cuerpo + botones como lista numerada). Ver
  // services/ecoDelBot.js.
  await ecoDelBot.registrarCuerpo(redis, whatsappNumber, payload.body);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
    const text = await response.text();
    console.log("📨 WATI interactive status:", response.status);
    if (response.status >= 400) {
      console.log("📨 WATI interactive error:", text);
      return false;
    }
    return true;
  } catch (err) {
    console.log("❌ Error enviando interactive:", err?.message || err);
    return false;
  }
}

// ================================
// ENVÍO DE ALERTAS AL STAFF
// Usa el template "staff_alerta", ya aprobado en WATI.
// (HANDOFF_ALERT_NUMBERS y el vigilante se declaran arriba, antes de
//  sendWatiMessage — ver la nota de TDZ ahí.)
// ================================

// WATI aguanta ~1,5 s entre llamadas antes de tirar 429.
const WATI_PAUSA_MS = 1500;
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// Manda una alerta a los números del grupo que toque, en serie y espaciadas.
// Devuelve true solo si al menos un destinatario la recibió de verdad.
// El vigilante de espera es OPERACION: un cliente esperando respuesta no es
// una cotizacion, y es justo el tipo de aviso que Vicente no queria que le
// cayera a Kati.
async function mandarAlertaStaff(tipo, detalle, grupo = "operacion") {
  const destinos = destinatarios(grupo);
  let algunaOk = false;
  for (let i = 0; i < destinos.length; i++) {
    if (i > 0) await dormir(WATI_PAUSA_MS);
    const ok = await sendWatiTemplate(destinos[i], "staff_alerta", [tipo, detalle]);
    if (ok) algunaOk = true;
  }
  return algunaOk;
}

// Manda las alertas que toquen. La llama el cron interno y el endpoint
// /cron/vigilante.
//
// Si WATI rechaza el envío (429, 400, red caída), se DESMARCA el aviso para
// que el próximo tick lo reintente. Sin esto, una alerta rechazada quedaba
// marcada como enviada por 26 h: Lili nunca la recibía y los logs decían que sí.
async function enviarAlertasEspera() {
  let alertas = [];
  try {
    alertas = await vigilante.revisarEsperas();
  } catch (e) {
    console.log("⚠️ vigilante revisar:", e?.message);
    return { enviadas: 0, error: e?.message };
  }
  if (!alertas.length) return { enviadas: 0 };

  let enviadas = 0;
  const fallidas = [];
  for (let i = 0; i < alertas.length; i++) {
    const a = alertas[i];
    if (i > 0) await dormir(WATI_PAUSA_MS);
    const { tipo, detalle } = textoAlertaEspera(a);
    // El nivel rápido (5 min) va SOLO al teléfono del local; los de 20 min y
    // 20 h siguen cayendo en operación. Ver services/rutaAlertas.js.
    const ok = await mandarAlertaStaff(tipo, detalle, GRUPO_POR_NIVEL[a.nivel] || "operacion");
    if (ok) {
      enviadas++;
      logEvent("espera_alerta_enviada", {
        from: a.telefono, nivel: a.nivel, minutos: a.minutos, horas: a.horas,
      });
    } else {
      fallidas.push(a.nivel);
      await vigilante.desmarcarAviso(a.telefono, a.nivel);
      logEvent("espera_alerta_fallida", { from: a.telefono, nivel: a.nivel });
    }
  }
  return {
    enviadas,
    niveles: alertas.map((a) => a.nivel),
    fallidas: fallidas.length || undefined,
  };
}

// Aviso de canal que el bot no puede responder (Instagram / Messenger).
// Uno por contacto por día: si alguien insiste por Instagram no hay que
// bombardear a Lili con la misma alerta.
//
// El día se calcula en hora de Costa Rica, no UTC: con UTC el contador cambiaba
// a las 6 de la tarde y dos mensajes a las 17:59 y 18:01 generaban dos alertas.
async function avisarCanalNoSoportado({ canal, remitente, texto }) {
  const etiqueta = etiquetaCanal(canal);
  const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Costa_Rica" });
  const clave = `canal_avisado:${String(remitente).replace(/\D/g, "")}:${hoy}`;
  try {
    const primera = await redis.set(clave, "1", { nx: true, ex: 86400 });
    if (!primera) return false;
  } catch (_) {
    // Si Redis falla preferimos avisar (puede repetirse) antes que callar.
  }
  const { tipo, detalle } = textoAlertaCanal({
    canalEtiqueta: etiqueta,
    remitente: String(remitente),
    texto,
  });
  const ok = await mandarAlertaStaff(tipo, detalle);
  if (!ok) {
    // Esta alerta es el ÚNICO salvavidas del cliente que escribió por un canal
    // que el bot no puede contestar. Si no salió, se borra la marca para que el
    // próximo mensaje de esa persona lo vuelva a intentar.
    try { await redis.del(clave); } catch (_) {}
    logEvent("canal_no_soportado_alerta_fallida", { canal, from: String(remitente) });
    return false;
  }
  logEvent("canal_no_soportado_avisado", { canal, from: String(remitente) });
  return true;
}

async function notifyHandoffAlert({ reason, clientPhone, clientName, originalText,
                                    grupo = "operacion" }) {
  // Calcular hora "atender antes de" en hora Costa Rica. Usa el SLA del staff,
  // no la ventana de silencio del bot (son cosas distintas: ver STAFF_SLA_MS).
  const slaDeadline = new Date(Date.now() + STAFF_SLA_MS);
  const hhmm = slaDeadline.toLocaleTimeString("es-CR", {
    timeZone: "America/Costa_Rica",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  });

  const phoneMasked = clientPhone ? `***${String(clientPhone).slice(-8)}` : "desconocido";
  const namePart = clientName ? `${clientName} ` : "";
  const msgPart = originalText ? ` · Mensaje: "${String(originalText).slice(0, 80)}"` : "";
  const detalle = `${namePart}(${phoneMasked})${msgPart}. Atender en WATI antes de ${hhmm}.`;

  // Disparar en paralelo, pero solo al grupo que le toca esta alerta.
  const destinos = destinatarios(grupo);
  await Promise.all(destinos.map(num =>
    sendWatiTemplate(num, "staff_alerta", [reason, detalle])
  ));

  logEvent("handoff_alert_sent", {
    reason,
    grupo,
    targets_count: destinos.length,
    client: phoneMasked
  });
}

// ================================
// FALLBACK ESCALADO
// ================================
// El aiFallbackService tiene una frase de escape fija para cuando no sabe algo.
// Repetirla textual una y otra vez le deja el trabajo al cliente ("escribí
// asesor") y no le avisa a nadie: si el cliente no escribe la palabra, la
// consulta se pierde en silencio. El 10-ago salió 3 veces idéntica en un mismo
// chat y sólo se salvó porque Vicente estaba mirando la bandeja.
//
// Regla: a la SEGUNDA vez seguida que el bot no sepa, deja de repetir y escala
// solo — activa handoff, avisa al staff y le dice al cliente que ya lo hizo.
// La racha se resetea en cuanto el bot logra responder algo útil.
const FALLBACK_STREAK_TTL_S = 30 * 60;
const FALLBACK_ESCALA_EN = Number(process.env.FALLBACK_ESCALA_EN) || 2;

const FALLBACK_ESCALADO_MESSAGE = `Esto mejor te lo contesta alguien del equipo 💚

Ya les avisé — te escriben por acá en un momento.
Si es urgente, llamá al 6303 8030.`;

// Detecta la frase de escape del prompt. Hay dos variantes ("Esa info exacta
// no la tengo a mano" y "Esa no la tengo a mano"); ambas comparten este trozo.
function esFraseDeEscape(reply) {
  return String(reply || "").toLowerCase().includes("no la tengo a mano");
}

function fallbackStreakKey(from) {
  return `fallback_streak:${String(from).replace(/\D/g, "")}`;
}

async function bumpFallbackStreak(from) {
  try {
    const key = fallbackStreakKey(from);
    const n = await redis.incr(key);
    await redis.expire(key, FALLBACK_STREAK_TTL_S);
    return n;
  } catch (e) {
    // Si Redis falla, tratar como primera vez: preferimos repetir la frase
    // una vez de más antes que escalar a un humano por error.
    console.log("fallback streak error:", e.message);
    return 1;
  }
}

async function resetFallbackStreak(from) {
  try {
    await redis.del(fallbackStreakKey(from));
  } catch (_) {}
}


// ================================
// NORMALIZACIÓN PAYLOAD WATI (OBLIGATORIO)
// ================================
function normalizeWatiPayload(body) {
  const b = body || {};

  // eventType: múltiples variantes posibles
  const eventType =
    b.eventType ||
    b.event_type ||
    b.type ||
    b.event ||
    (b.event && b.event.type) ||
    null;

  // from / waId: múltiples variantes posibles
  const from =
    b.waId ||
    b.wa_id ||
    b.whatsappNumber ||
    b.from ||
    b.sender ||
    b.senderId ||
    b.contact?.waId ||
    b.contact?.wa_id ||
    b.contacts?.[0]?.wa_id ||
    b.contacts?.[0]?.waId ||
    b.messages?.[0]?.from ||
    null;

  // text: múltiples variantes posibles.
  // Si el cliente tocó un botón interactivo, WATI manda buttonReply / interactiveButtonReply
  // — preferimos el ID del botón (ej "1", "2") sobre el texto visible ("🍽️ Comer en Plaza")
  // porque los handlers de estado del bot ya reaccionan a "1", "2", "3".
  // Toda la cadena vive en services/leerBoton.js, con el porque y su prueba
  // contra el webhook real que rompio el caso Juan Ramirez.
  const buttonReplyId = idDeBoton(b);

  // Detección heurística: si llega cualquier indicador de reply pero no extrajimos ID,
  // loggeamos para diagnóstico (estaremos pegando shapes nuevos).
  if (!buttonReplyId) {
    const looksLikeReply =
      b.buttonReply || b.interactiveButtonReply || b.interactive ||
      b.button || b.listReply || b.message?.interactive ||
      b.messages?.[0]?.interactive || b.messages?.[0]?.button_reply ||
      b.eventType === "interactiveButtonReply" || b.eventType === "interactiveListReply";
    if (looksLikeReply) {
      console.log("⚠️ Button reply detectado pero shape desconocido:", JSON.stringify(b).slice(0, 500));
    }
  } else {
    console.log("✅ Button reply parseado, id:", buttonReplyId);
  }

  const rawTextCrudo =
    buttonReplyId ||
    (typeof b.text === "string" ? b.text : null) ||
    b.messageText ||
    b.message?.text ||
    b.message?.body ||
    b.messages?.[0]?.text?.body ||
    b.messages?.[0]?.text ||
    b.messages?.[0]?.body ||
    "";

  // Cuando WATI no manda el shape de botón sino el texto plano de la etiqueta
  // ("🎾 Jugar pádel"), los handlers no lo reconocían y el bot se quedaba
  // mudo. Medido el 27-sep: 5 toques de botón sin ninguna respuesta, 3 de
  // ellos "Hablar asesor" — o sea, clientes pidiendo un humano sin que se
  // disparara la alerta al staff. Acá traducimos la etiqueta de vuelta a su id.
  // textoDeBotonAId tambien se le aplica a lo que salio del boton: ahora que
  // un boton puede entregar su ETIQUETA en vez de un id, "🍽️ Comer en Plaza"
  // tiene que seguir llegando a los handlers como "1".
  const rawText =
    textoDeBotonAId(buttonReplyId) || buttonReplyId ||
    textoDeBotonAId(rawTextCrudo) || rawTextCrudo;

  // ¿Vino de un toque de botón o lo escribió a mano? Importa para los flujos
  // con menú numerado: un "3" tecleado es la opción 3, pero un "3" que salió
  // del botón "Hablar asesor" es un cliente pidiendo un humano.
  const esBoton = Boolean(buttonReplyId || textoDeBotonAId(rawTextCrudo));

  // senderName: nombre del contacto desde WhatsApp.
  // Distintos shapes según versión del webhook de WATI / WhatsApp Cloud API.
  const senderName =
    b.senderName ||
    b.sender_name ||
    b.waName ||
    b.wa_name ||
    b.name ||
    b.contact?.name ||
    b.contact?.profile?.name ||
    b.contacts?.[0]?.profile?.name ||
    b.contacts?.[0]?.name ||
    null;

  return {
    eventType: typeof eventType === "string" ? eventType : null,
    from: from ? String(from).trim() : null,
    rawText: (rawText || "").toString(),
    senderName: senderName ? String(senderName).trim() : null,
    esBoton
  };
}

// ================================
// WEBHOOK WHATSAPP (WATI)
// ================================
// Handler extraído como función para poder invocarse desde /demo/message también
async function whatsappHandler(req, res) {
  // Regla: WATI debe recibir 200 siempre.
  try {
    // En modo demo no logueamos el body crudo (es muy ruidoso)
    if (!isDemoSession(req.body?.waId)) {
      console.log("📥 WEBHOOK RAW:", JSON.stringify(req.body, null, 2));
    }
    const { eventType, from, rawText, senderName, esBoton } = normalizeWatiPayload(req.body);
    const text = rawText.trim().toLowerCase();

    if (!from) return res.sendStatus(200);
    const messageId = req.body?.id || req.body?.messages?.[0]?.id || `${from}_${rawText}_${Math.floor(Date.now() / 5000)}`;
    // Saltar dedup en Redis para sesiones demo (cada mensaje del visitante es siempre nuevo)
    if (!isDemoSession(from)) {
      const isNew = await redis.set(`dedup:${messageId}`, "1", { nx: true, ex: 300 });
      if (!isNew) return res.sendStatus(200);
    }

    const isClientMessage = !eventType || eventType === "message" || eventType === "message_received";

    // ¿Lo mandó la casa?
    //
    // `owner` es la bandera real: true = saliente. Y NO se puede usar
    // operatorEmail para esto, aunque parezca: WATI lo manda TAMBIÉN en los
    // mensajes entrantes, porque es el correo del agente ASIGNADO al ticket,
    // no de quien escribió.
    //
    // La primera versión lo incluía y era un bug grave: sobre los 43 webhooks
    // reales capturados de producción, 27 de 28 mensajes ENTRANTES traían
    // operatorEmail, así que quedaban marcados como salientes. Consecuencia: el
    // vigilante de espera no arrancaba reloj en ninguna conversación que
    // hubiera pasado por un agente — exactamente los casos de Luisa y Karol
    // que lo motivaron. La función nacía muerta y las pruebas no lo veían,
    // porque los payloads de prueba los había escrito a mano sin ese campo.
    // Lo cazó el arnés de regresión (tests/replay.js) en su primera corrida.
    const esSaliente = eventType === "sessionMessageSent" || req.body?.owner === true;

    // ════════════════════════════════════════════════════════════════════
    // SEGURO DE CANAL — Instagram / Facebook Messenger
    // ════════════════════════════════════════════════════════════════════
    // Desde el 10-nov-2026 la cuenta de WATI tiene conectados Instagram y
    // Messenger. Pero la API REST de WATI NO puede responder por ahí (su doc:
    // "WhatsApp and Instagram today. TikTok and Messenger are coming soon" /
    // "Not in the API yet"), y sendWatiMessage fuerza
    // channelPhoneNumber:"50683436583" con to.replace(/\D/g,"").
    //
    // Sin este guard, un DM de Instagram haría que el bot intente mandar un
    // WhatsApp a un ID de 17 dígitos: WATI lo rechaza y el cliente NO RECIBE
    // NADA. Falla callado, que es el peor modo de falla. Mejor avisarle a una
    // persona y que conteste en la bandeja.
    //
    // VA ANTES DEL FILTRO DE ANTIGÜEDAD (F1.6), a propósito: este guard no le
    // responde nada al cliente, solo le avisa a una persona, así que que el
    // mensaje tenga más de 2 minutos no lo invalida. Si fuera después, tras un
    // redeploy de Render —cuando WATI re-encola los webhooks acumulados— todos
    // los DM de Instagram de esos minutos se descartarían y nadie se enteraría:
    // el mismo modo de falla silencioso que este guard existe para eliminar.
    //
    // Tampoco se exige isClientMessage: WATI podría entregar los mensajes de IG
    // con un eventType propio ("image", "instagram", lo que sea) y entonces el
    // guard no aplicaría y el mensaje se perdería en el 200 del final.
    if (!esSaliente) {
      const canal = detectarCanal(req.body);
      if (!esWhatsApp(canal)) {
        logEvent("canal_no_soportado", {
          from,
          canal,
          event_type: eventType || null,
          text_preview: (rawText || "").slice(0, 60),
        });
        avisarCanalNoSoportado({ canal, remitente: from, texto: rawText }).catch((e) =>
          console.log("⚠️ aviso canal:", e?.message)
        );
        return res.sendStatus(200);
      }
    }

    // F1.6 — Ignorar mensajes "viejos" que WATI re-encoló post-redeploy o tras
    // downtime. Si el cliente escribió hace >2 minutos, ya no está esperando
    // respuesta y mandarle algo ahora genera mensajes "fantasma" confusos.
    // Solo aplica a mensajes entrantes del cliente (no a sessionMessageSent
    // ni eventos del sistema).
    if (isClientMessage && req.body?.timestamp) {
      const msgTimestampSec = parseInt(req.body.timestamp, 10);
      if (msgTimestampSec > 0) {
        const ageSec = Math.floor(Date.now() / 1000) - msgTimestampSec;
        if (ageSec > 120) {
          console.log(`⏭️ Mensaje viejo ignorado (${ageSec}s atrás): "${(rawText || "").slice(0, 40)}"`);
          logEvent("stale_message_ignored", {
            from,
            age_seconds: ageSec,
            text_preview: (rawText || "").slice(0, 40)
          });
          return res.sendStatus(200);
        }
      }
    }

    // ================================
    // INICIALIZAR ESTADO
    // ================================
    if (!userState[from]) userState[from] = "MENU_PRINCIPAL";
    getUserCart(from);
    getUserMeta(from);
    const profile = getUserProfile(from);
    const handoff = getUserHandoff(from);

    // F1.2 — log de mensaje entrante
    if (eventType === "message_received" || eventType === "message" || !eventType) {
      logEvent("message_received", {
        from,
        state: userState[from],
        text_preview: (rawText || "").slice(0, 60),
        has_name: !!profile.name
      });

    }

    // ── Vigilante de espera: arrancar el reloj ──
    // Si ya había uno corriendo no se reinicia: la espera se cuenta desde el
    // PRIMER mensaje sin contestar (Luisa escribió 22:55 y 22:56 — el reloj va
    // desde 22:55). Se apaga cuando el bot responde sin handoff, o cuando un
    // humano escribe.
    //
    // Incluye los mensajes CON ADJUNTO y sin texto. Eso no es un detalle: el
    // caso Karol era un comprobante de SINPE, y lo normal es que el cliente
    // mande la CAPTURA del SINPE o una nota de voz. Con rawText vacío el
    // vigilante los ignoraba por completo — justo los mensajes de más valor.
    if (!esSaliente && !isDemoSession(from)) {
      const textoVigilante = textoParaVigilante(req.body, eventType, rawText);
      if (textoVigilante) {
        vigilante
          .marcarEspera(from, {
            nombre: profile.name || senderName || "",
            texto: textoVigilante,
          })
          .catch(() => {});
      }
    }

    // ════════════════════════════════════════════════════════════════════
    // TICKET ASIGNADO EN WATI → EL BOT SE CALLA
    // ════════════════════════════════════════════════════════════════════
    // El handoff duraba 30 min desde el último mensaje del humano
    // (HANDOFF_DURATION_MIN) y se vencía solo. Eso reventó con Alejandra el
    // 10-nov-2026: a las 19:09 un humano le dijo "cocina indica unos 40 min".
    // El handoff venció a las 19:39 — ANTES de que la comida estuviera lista —
    // y cuando ella preguntó "¿maso menos cuánto falta?" a las 19:49 contestó
    // el bot, y además le mandó la promo del martes sushiero TRES veces
    // mientras esperaba su pedido. El humano volvió a las 19:55.
    //
    // O sea: cada vez que un humano promete más de 30 minutos, el bot tiene
    // garantizado meterse. Y el reloj no es la verdad de quién atiende.
    //
    // La verdad la tiene WATI: `assignedId` viene en el webhook del mensaje
    // ENTRANTE y dice si el ticket está asignado a un agente. Verificado en la
    // conversación de Alejandra: antes de que el humano entrara (18:46) los
    // mensajes del cliente llegaban SIN assignedId; después, todos con él.
    //
    // Se refresca la ventana en vez de volverla eterna: si en WATI cierran o
    // desasignan el ticket, el handoff se vence solo 30 min después del último
    // mensaje. Así no queda un cliente al que el bot nunca le vuelva a hablar.
    const ticketAsignado = !esSaliente && isClientMessage && !isDemoSession(from) &&
      Boolean(req.body?.assignedId);

    if (ticketAsignado && from) {
      const handoff = getUserHandoff(from);
      const yaEstaba = handoff.active;
      handoff.active = true;
      handoff.until = Date.now() + HANDOFF_DURATION_MS;
      if (!yaEstaba) {
        handoff.notified = true; // no re-alertar: el humano YA está adentro
        logEvent("handoff_por_ticket_asignado", {
          from,
          operator: req.body?.operatorName || null,
          text_preview: (rawText || "").slice(0, 60),
        });
      }
      saveHandoffState();
    }

    // Eventos de asignación/cierre (si tu WATI los manda así)
    if (eventType === "chat_assigned") {
      handoff.active = true;
      handoff.until = 0;
      handoff.notified = true;
      return res.sendStatus(200);
    }

    if (eventType === "chat_closed" || eventType === "chat_unassigned") {
      clearUserHandoff(from);
      return res.sendStatus(200);
    }

    // ═══════════════════════════════════════════════════════════════════
    // MUNDIAL 2026 INTERCEPTOR — additive, no toca flujo existente
    // GUARDS:
    //   1. Solo procesa mensajes ENTRANTES del cliente, NUNCA eventos del
    //      sistema como sessionMessageSent (que son nuestros propios envios).
    //      Sin este guard, el bot se respondia a si mismo en loop infinito.
    //   2. Requiere texto no vacio.
    // ═══════════════════════════════════════════════════════════════════
    const __isUserMessage = !eventType || eventType === "message" || eventType === "message_received";
    if (__isUserMessage && text && text.length > 0) {
      // ═══ EMPLEADOS PILOTO MI TRABAJO — silenciar bot temporalmente ═══
      // 18 colaboradores recibieron el aviso de RRHH (14-sep-2026) con el link
      // del fichaje móvil. Van a responder "ENTERADO(A)", "gracias", "app",
      // etc., y palabras como "app" o "sellos" gatillarían el rewardsHandler.
      // Para no confundirlos con respuestas cruzadas, el bot los ignora
      // durante el piloto. Retirar cuando termine.
      try {
        const { esEmpleadoPiloto } = require("./services/empleadosBlocklist");
        if (esEmpleadoPiloto(from)) {
          console.log(`🔇 empleado piloto — bot silenciado para ${from.slice(-4)}`);
          return res.sendStatus(200);
        }
      } catch (e) {
        console.log("⚠️ empleadosBlocklist error:", e?.message);
      }

      // ═══ PRECIOS HANDLER (Combos Mundialistas) — DESACTIVADO 2026-07-08 ═══
      // El Mundial esta por terminar, ya no se necesitan los combos temporales.
      // Codigo mantenido en services/preciosHandler.js por si se reactiva en otro evento.
      // Para reactivar: descomentar el bloque de abajo.
      /*
      try {
        const __precios = await require("./services/preciosHandler").handle({
          from, text, sendWatiMessage, sendWatiImage,
        });
        if (__precios?.handled) return res.sendStatus(200);
      } catch (e) {
        console.log("⚠️ preciosHandler error:", e?.message);
      }
      */

      // ═══ MUNDIAL HANDLER (quiniela) — DESACTIVADO 2026-07-08 ═══
      // Mundial casi termina, no se necesita mas la quiniela ni sus respuestas.
      // Codigo mantenido en services/mundialHandler.js por si se reactiva.
      /*
      const __mundial = await require("./services/mundialHandler").handle({ from, text, sendWatiMessage });
      if (__mundial?.handled) return res.sendStatus(200);
      */

      // ═══ REWARDS HANDLER — Auto-responde con link a app Rewards ═══
      // Activo desde 2026-08-19 post-migracion sin link en comunicado.
      // Solo dispara si mensaje corto contiene keywords claros (link, app, sellos, etc)
      // y no responde mas de 1 vez cada 24h al mismo numero.
      try {
        const __rewards = await require("./services/rewardsHandler").handle({
          from, text, sendWatiMessage,
        });
        if (__rewards?.handled) return res.sendStatus(200);
      } catch (e) {
        console.log("⚠️ rewardsHandler error:", e?.message);
      }

      // ═══ PROMO SUSHI HANDLER — Ventana temporal 14-sep al 21-sep-2026 ═══
      // Aviso: este martes 15 NO hay 2x1 Sushi, regresa el martes 22.
      // Se apaga solo despues del 22 sep (chequea fecha internamente).
      try {
        const __sushi = await require("./services/promoSushiHandler").handle({
          from, text, sendWatiMessage,
        });
        if (__sushi?.handled) return res.sendStatus(200);
      } catch (e) {
        console.log("⚠️ promoSushiHandler error:", e?.message);
      }
    }

    if (eventType === "sessionMessageSent") {
      // Los números del staff nunca llevan handoff ni reloj: lo que les llega
      // son nuestras propias alertas.
      //
      // Hace falta un atajo explícito porque el detector de "eco del bot" de
      // más abajo compara el texto contra el set bot_sent_texts, y una
      // PLANTILLA no se puede registrar ahí: WATI manda el texto ya renderizado
      // (encabezado fijo + parámetros), que no coincide con nada que el bot
      // haya guardado. Sin este atajo, cada alerta al staff activaba un handoff
      // falso sobre el contacto de Lili y escribía estado en Redis.
      const esNumeroStaff = from &&
        HANDOFF_ALERT_NUMBERS.includes(String(from).replace(/\D/g, ""));
      if (esNumeroStaff) return res.sendStatus(200);

      // ═══ MUNDIAL 2026: Activar modo Mundial para destinatario si fue template Mundial ═══
      // WATI no manda templateName en sessionMessageSent, solo el text.
      // Detectamos por contenido: si el texto contiene strings unicos del template
      // del Mundial, asumimos que es el template y activamos al contacto.
      try {
        const tplName = req.body?.templateName
                     || req.body?.template_name
                     || req.body?.template?.name
                     || "";
        const tplText = typeof req.body?.text === "string" ? req.body.text : "";
        const isMundialByName = typeof tplName === "string" && tplName.length > 0 &&
          (tplName.toLowerCase().includes("mundial") ||
           tplName === "cotorreo_invitacion_mundial");
        // Detectores por contenido del texto del template (strings unicos del template)
        const isMundialByText = (
          tplText.includes("Cotorreo 2026") ||
          tplText.includes("quiniela mundialista") ||
          tplText.includes("mundial.grupocotorreo.com") ||
          tplText.includes("partido inaugural es el 11 de junio")
        );
        const isMundialTemplate = isMundialByName || isMundialByText;
        console.log("📤 sessionMessageSent — tplName:", JSON.stringify(tplName),
                    "| isMundial(name):", isMundialByName,
                    "| isMundial(text):", isMundialByText,
                    "| from:", from?.slice(-4));
        if (isMundialTemplate && from) {
          await require("./services/mundialHandler").activateForContact(from);
          logEvent("mundial_activated", {
            from,
            via: isMundialByName ? "templateName" : "textContent"
          });
        }
      } catch (e) {
        console.log("⚠️ Error detectando template Mundial:", e.message);
      }

      // BOT_SELF_EMAIL: la cuenta admin bajo la cual el bot envía mensajes.
      // WATI marca cada sendWatiMessage/sendWatiImage con este operatorEmail.
      //
      // PROBLEMA: si un HUMANO (Vicente/Mariela) responde desde WATI dashboard
      // con la misma cuenta admin, tambien tiene ese email. Excluir email solo
      // NO alcanza — hay que distinguir eco del bot vs humano usando la cuenta.
      //
      // SOLUCION: sendWatiMessage guarda el TEXTO enviado en el set Redis
      // bot_sent_texts:{numero} con TTL 60s. En este webhook comparamos el
      // texto entrante:
      //  - Es miembro del set → es eco del bot → NO activar handoff
      //  - NO es miembro → humano escribió a mano → activar handoff
      // Zero falsos positivos por timing (a diferencia del check por TTL previo).
      const BOT_SELF_EMAIL = process.env.BOT_SELF_EMAIL || "vicentebenitezg@gmail.com";
      const opEmail = req.body?.operatorEmail;
      let esEcoDelBot = false;
      if (opEmail === BOT_SELF_EMAIL && from) {
        try {
          const cleanFrom = String(from).replace(/\D/g, "");
          const inboundText = normalizeMsgText(req.body?.text || "");
          if (inboundText) {
            const isMember = await redis.sismember(`bot_sent_texts:${cleanFrom}`, inboundText);
            esEcoDelBot = !!isMember;
            // Segunda vuelta para los mensajes INTERACTIVOS (el menu
            // principal). No pueden compararse por igualdad porque WATI los
            // ecoa renderizados, con el encabezado y los botones pegados.
            if (!esEcoDelBot) {
              esEcoDelBot = await ecoDelBot.cuerpoCoincide(redis, cleanFrom, inboundText);
            }
          } else {
            // Sin texto (probablemente imagen sin caption) — fallback conservador:
            // asumir eco para no callar al bot por error en un evento raro.
            esEcoDelBot = true;
          }
        } catch (_) { esEcoDelBot = false; }
      }
      const isHuman = opEmail &&
                      !opEmail.includes("api-token-user") &&
                      !esEcoDelBot;
      if (isHuman && from) {
        // Un humano SÍ atendió: acá se apaga el reloj del vigilante. Es el
        // único camino que lo apaga cuando hay handoff activo.
        // Se pasa la hora del mensaje saliente para no borrar el reloj de una
        // pregunta que el cliente hizo DESPUÉS (WATI reintenta webhooks y no
        // garantiza el orden).
        if (!isDemoSession(from)) {
          const tsSaliente = Number(req.body?.timestamp) > 0
            ? Number(req.body.timestamp) * 1000
            : Date.now();
          vigilante.limpiarEspera(from, tsSaliente).catch(() => {});
        }

        const handoff = getUserHandoff(from);
        handoff.active = true;
        handoff.until = Date.now() + HANDOFF_DURATION_MS;
        handoff.notified = true;
        saveHandoffState();
        console.log("👤 Handoff activado:", req.body.operatorName);
        logEvent("handoff_triggered", {
          from,
          mode: "auto_human_response",
          operator: req.body.operatorName || null,
          state_at_handoff: userState[from]
        });
      }
      return res.sendStatus(200);
    }

    // Si viene un eventType diferente a mensaje, ignorar (pero 200)
    if (eventType && eventType !== "message_received" && eventType !== "message") {
      return res.sendStatus(200);
    }

    // ================================
    // HANDOFF MANUAL (ASESOR)
    // ================================
   if (text === "tomar" || rawText.toLowerCase().includes("soy tu asesor de grupo cotorreo")) {
      const wasActive = isHandoffActive(from);
     handoff.active = true;
      handoff.until = Date.now() + HANDOFF_DURATION_MS;
      if (!wasActive) handoff.notified = false;
      saveHandoffState();
      if (!wasActive) {
        logEvent("handoff_triggered", {
          from,
          mode: "manual_tomar",
          state_at_handoff: userState[from]
        });
      }
      return res.sendStatus(200);
    }

    if (text === "/liberar" || text === "liberar") {
      clearUserHandoff(from);
      await sendWatiMessage(from, "✅ Bot reactivado.");
      return res.sendStatus(200);
    }

    // ================================
    // ONBOARDING NOMBRE
    // ================================
    if (userState[from] === "ASK_NAME") {
      if (!rawText || isGlobalCommand(text)) {
        await sendWatiMessage(from, getNamePrompt());
        return res.sendStatus(200);
      }

      const nombreCandidate = rawText.trim();
      const esPedidoOTextoLargo =
        nombreCandidate.length > 40 ||
        /\d{4,}/.test(nombreCandidate) ||
        /(entregar|alistar|promo|pedido|sushi|pizza|orden|para|quiero|pueden|podrán|podr[aá]n)/i.test(nombreCandidate);

      if (esPedidoOTextoLargo) {
        await sendWatiMessage(from, "Solo necesito tu nombre para continuar 😊\n¿Cómo te llamás?");
        return res.sendStatus(200);
      }

      profile.name = nombreCandidate;
      userState[from] = "MENU_PRINCIPAL";
      await sendMenuPrincipal(from, profile.name);
      return res.sendStatus(200);
    }

    // 🔴 23-nov-2026. Mientras hay un humano asignado el bot se calla, y eso
    // esta bien: no queremos que interrumpa una conversacion de verdad. Pero
    // hasta hoy se callaba COMPLETO. Liliana escalo a las 19:51 y mando tres
    // mensajes mas a las 19:52 y 19:53: cero respuestas. El cliente queda
    // hablandole a una pared, y del otro lado puede no haber nadie mirando.
    //
    // Ahora se le acusa recibo UNA vez por ventana de handoff. Una, no mas:
    // si el equipo ya esta contestando, un bot repitiendo "estas en la fila"
    // seria peor que el silencio. El contador se reinicia solo cuando la
    // ventana se vence o se cierra (ver clearUserHandoff).
    if (isHandoffActive(from)) {
      const h = getUserHandoff(from);
      if (!h.acusado) {
        h.acusado = true;
        saveHandoffState();
        await sendWatiMessage(from,
          "Lo leí y ya está en la fila 💚\n\n" +
          "En un momento le contesta alguien del equipo. " +
          "Si es urgente, llamá al 6303 8030.");
        logEvent("handoff_acuse", { from });
      }
      return res.sendStatus(200);
    }

    // F1.8 — Si no tenemos el nombre del cliente, intentar leerlo del payload
    // de WATI (lo trae como senderName / contact.profile.name según versión).
    // Solo si el campo viene vacío caemos al fallback de preguntárselo.
    if (!profile.name && senderName) {
      const candidate = senderName.replace(/\d+/g, "").trim();
      // descartar "WhatsApp User", números puros o cosas raras
      if (candidate && candidate.length >= 2 && candidate.length <= 60 &&
          !/^whatsapp\s*user$/i.test(candidate)) {
        profile.name = candidate.split(" ").slice(0, 3).join(" "); // máx 3 palabras
        logEvent("name_autopopulated", { from, source: "wati_payload" });
      }
    }

    if (!profile.name) {
      userState[from] = "ASK_NAME";
      await sendWatiMessage(from, getNamePrompt());
      return res.sendStatus(200);
    }

    // ================================
    // FIESTAS — Califica y cotiza (empresa, fin de curso, cumpleaños)
    //
    // VA ANTES DEL SHORTCUT DE RESERVAS A PROPÓSITO: "fiesta de la empresa
    // en las canchas" contiene "canchas", así que el shortcut lo agarraba
    // y mandaba el link de reservar pádel. Un lead de ₡200k se perdía
    // como si fuera una reserva de cancha de ₡15k.
    //
    // Mientras dura el flujo, userState queda en FIESTA_FLUJO (está en
    // strictStates), así que ni el shortcut de reservas ni el fallback de
    // IA se meten a contestar las respuestas del cliente.
    //
    // Si el handler devuelve handled:false (error interno o no es fiesta),
    // todo sigue igual que antes y F1.9 más abajo hace de red.
    // ================================
    {
      const enFiesta = userState[from] === "FIESTA_FLUJO";
      if (enFiesta || !hasActiveUserFlow(userState[from], profile)) {
        try {
          const __fiesta = await require("./services/fiestasHandler").handle({
            from, rawText, profile, continuar: enFiesta, esBoton, redis,
            sendWatiMessage, notifyHandoffAlert, logEvent,
          });
          if (__fiesta?.salir) {
            userState[from] = "MENU_PRINCIPAL";       // se sale: sigue el flujo normal
          } else if (__fiesta?.handled) {
            userState[from] = __fiesta.dentro ? "FIESTA_FLUJO" : "MENU_PRINCIPAL";
            return res.sendStatus(200);
          }
        } catch (e) {
          console.log("⚠️ fiestasHandler error:", e?.message);
        }
      }
    }

    // ================================
    // CIERRES Y HORARIOS POR FECHA
    // Va antes del shortcut de reservas: "¿pádel hoy?" en un día cerrado recibía
    // el link para reservar. El handoff ya se revisó arriba, así que con una
    // persona atendiendo el bot sigue callado. Quejas, pedidos en curso y "quiero
    // hablar con alguien" siguen su camino de siempre. No toca userState.
    // ================================
    if (!hasActiveUserFlow(userState[from], profile) &&
        !requiereHumano(text) && !containsBlockedAIIntent(text)) {
      const avisoHorario = horarioEspecial.respuestaPara(text);
      if (avisoHorario) {
        await sendWatiMessage(from, avisoHorario);
        logEvent("horario_especial_sent", { from, text_preview: (text || "").slice(0, 60) });
        return res.sendStatus(200);
      }
    }

    // ================================
    // SHORTCUT RESERVAS — mandar link de form
    // (Reemplaza el flujo conversacional viejo de reservas que no funcionaba.
    //  Solo intercepta si NO hay flujo activo crítico — para no romper carrito,
    //  onboarding, ni mensajes en curso.)
    // ================================
    {
      const normalizedRes = (text || "")
        .trim()
        .toLowerCase()
        .replace(/[¡!¿?]/g, "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "");

      const wantsAlpadel = /(\balpadel\b|\bcancha\b|\bcanchas\b|\bpadel\b|\bpaddle\b|\bjugar padel\b|\bjugar paddle\b)/.test(normalizedRes);
      const wantsCotorreo = /(\bmesa\b|\bmesas\b|\breservar mesa\b|\balmorzar\b|\bcenar\b|\bcomer en cotorreo\b|\bplaza cotorreo\b)/.test(normalizedRes);
      const wantsGeneric = /(\breservar\b|\breserva\b|\breservacion\b|\bquiero reservar\b)/.test(normalizedRes);

      if (!hasActiveUserFlow(userState[from], profile) && (wantsAlpadel || wantsCotorreo || wantsGeneric)) {
        const firstName = (profile.name || "").split(" ")[0];

        if (wantsAlpadel && !wantsCotorreo) {
          const link = buildReservasLink("alpadel", from);
          await sendWatiMessage(from,
            `🎾 ¡Dale, ${firstName}! Reservá tu cancha acá:\n\n` +
            `👉 ${link}\n\n` +
            `Ya te identificamos por tu WhatsApp — entrás directo al form. Llenalo y te confirmamos por este chat.\n\n` +
            `Si preferís que te atienda una persona, escribí *asesor*.` +
            await getPromoCola(from, "padel")
          );
          userState[from] = "MENU_PRINCIPAL";
          logEvent("reservation_link_sent", { from, kind: "alpadel" });
          return res.sendStatus(200);
        }

        if (wantsCotorreo && !wantsAlpadel) {
          const link = buildReservasLink("cotorreo", from);
          await sendWatiMessage(from,
            `🍽️ ¡Dale, ${firstName}! Reservá tu mesa acá:\n\n` +
            `👉 ${link}\n\n` +
            `Ya te identificamos por tu WhatsApp — entrás directo al form. Llenalo y te confirmamos por este chat.\n\n` +
            `Si preferís que te atienda una persona, escribí *asesor*.` +
            await getPromoCola(from, "comida")
          );
          userState[from] = "MENU_PRINCIPAL";
          logEvent("reservation_link_sent", { from, kind: "cotorreo" });
          return res.sendStatus(200);
        }

        // Ambiguo: solo dijo "reservar" sin contexto, o mencionó ambos.
        // Mandamos link sin tipo para que el cliente elija dentro de la app.
        const linkAmbiguo = buildReservasLink(null, from);
        await sendWatiMessage(from,
          `👋 ¡Hola ${firstName}! Reservá acá y elegís dentro entre cancha o mesa:\n\n` +
          `👉 ${linkAmbiguo}\n\n` +
          `Si preferís hablar con una persona, escribí *asesor*.` +
          await getPromoCola(from, "comida")
        );
        userState[from] = "MENU_PRINCIPAL";
        logEvent("reservation_link_sent", { from, kind: "ambiguous" });
        return res.sendStatus(200);
      }
    }

    // ================================
    // F1.9 — INTERCEPTOR DE EVENTOS / FIESTAS
    // Paquetes de eventos son ticket alto (~₡100k+). Antes estaban
    // escondidos en opción 6 del submenú Plaza con link a Drive.
    // Ahora detectamos keywords y mandamos handoff directo + catálogo.
    // ================================
    {
      const normalizedEv = (text || "")
        .trim()
        .toLowerCase()
        .replace(/[¡!¿?]/g, "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "");

      const wantsEvento = /(\bcumple\b|\bcumpleanos\b|\bcumpleaños\b|\bfiesta\b|\bfiestas\b|\bevento\b|\beventos\b|\bquinceanos\b|\bquinceaños\b|\baniversario\b|\bbautizo\b|\bgraduacion\b|\bgraduación\b|\bpaquete\b|\bpaquetes\b)/.test(normalizedEv);

      if (wantsEvento && !hasActiveUserFlow(userState[from], profile)) {
        const firstName = (profile.name || "").split(" ")[0];
        // F1.6 — Ya NO activamos handoff automático aquí. Mandamos el catálogo
        // y dejamos que el cliente decida si quiere humano (escribiendo "asesor").
        // Mantenemos al cliente en MENU_PRINCIPAL para que pueda seguir conversando.
        userState[from] = "MENU_PRINCIPAL";

        await sendWatiMessage(from,
          `🎈 ¡Qué bueno, ${firstName}! Mirá los paquetes de fiestas acá:\n\n` +
          `👉 https://fiestas.grupocotorreo.com\n\n` +
          `Para coordinar tu evento (fecha, precio, detalles), escribí *asesor* y te ponemos en contacto. 🎉`
        );
        logEvent("event_info_sent", { from, kind: "evento_fiesta" });
        // F1.6 — Ya NO disparamos notifyHandoffAlert aquí. El alert al staff
        // solo va cuando el cliente escribe "asesor" explícitamente.
        return res.sendStatus(200);
      }
    }

    // ================================
    // F1.10 — INTERCEPTOR 2x1 DE SUSHI
    // La promo del martes existía en el bot pero nunca decía CUÁLES rollos
    // aplican, así que la pregunta terminaba en la IA (que se la inventaba)
    // o en un humano. Acá la contestamos en código, con la lista cerrada.
    // Se responde cualquier día de la semana: si alguien pregunta un jueves,
    // igual quiere saber para volver el martes.
    // ================================
    {
      // ════════════════════════════════════════════════════════════════
      // ESTADO DEL PEDIDO Y QUEJAS → SIEMPRE A UNA PERSONA
      // ════════════════════════════════════════════════════════════════
      // El bot NO puede saber si la comida está lista: no ve la cocina ni el
      // express. Y contestar una queja con publicidad es peor que no contestar.
      //
      // Va ANTES del interceptor de sushi a propósito. "¿Ya está lista mi orden
      // de sushi?" trae palabra de sushi, así que si el interceptor corriera
      // primero se quedaría con el mensaje y mandaría la lista de precios —
      // que es exactamente lo que pasaba. El orden es parte del arreglo.
      //
      // Caso que lo motivó: Alejandra, 10-nov-2026 19:49. Un humano le había
      // dicho "unos 40min", el handoff venció a los 30, ella preguntó "¿maso
      // menos cuánto falta?" y el bot le contestó con la promo del martes,
      // tres veces.
      const motivoHumano = requiereHumano(text);
      if (motivoHumano && !hasActiveUserFlow(userState[from], profile)) {
        const handoff = getUserHandoff(from);
        handoff.active = true;
        handoff.until = Date.now() + HANDOFF_DURATION_MS;
        handoff.notified = true;
        saveHandoffState();

        await sendWatiMessage(from, FALLBACK_ESCALADO_MESSAGE);

        notifyHandoffAlert({
          reason: motivoHumano === "queja"
            ? "😟 Queja o reclamo"
            : "🍽️ Pregunta por su pedido",
          clientPhone: from,
          clientName: profile.name,
          originalText: rawText
        }).catch(e => console.log("alert error:", e?.message));

        logEvent("ruteado_a_humano", {
          from,
          motivo: motivoHumano,
          text_preview: (text || "").slice(0, 80)
        });
        return res.sendStatus(200);
      }

      // La decisión vive en services/intencionMensaje.js, con tabla de pruebas.
      // Antes estaba acá en línea con búsquedas de subcadena SIN límite de
      // palabra, y `que` entre ellas: o sea que las letras q-u-e, que viven
      // dentro de "porque" y "quería", bastaban para soltar la lista de
      // precios. Medido el 10-nov-2026: 7 de 12 frases reales salían mal,
      // incluida una QUEJA ("porque el sushi estaba frío") y una pregunta por
      // el pedido ("¿ya está lista mi orden de sushi?").
      if (preguntaPorRollos2x1(text) &&
          !hasActiveUserFlow(userState[from], profile)) {
        userState[from] = "MENU_PRINCIPAL";

        // ═══ PAUSA TEMPORAL 2x1 SUSHI — hasta 15-sep-2026 23:59 CR ═══
        // El 2x1 de este martes 15-sep no va. El interceptor normal decía
        // "SÍ hay 2x1" y confundía; durante la ventana respondemos con la
        // pausa. Después del 16-sep 05:59 UTC vuelve al mensaje de siempre.
        const PAUSA_SUSHI_HASTA = new Date("2026-09-16T05:59:00Z").getTime();
        if (Date.now() < PAUSA_SUSHI_HASTA) {
          await sendWatiMessage(from,
            "¡Hola! 🍣\n\n" +
            "Qué bueno que nos preguntás por el *2x1 en Sushi* — sos de las personas que no se pierden un martes con nosotros 🙌\n\n" +
            "*Esta semana el 2x1 le da descanso.* Este martes 15 de septiembre NO habrá 2x1.\n\n" +
            "📆 *Regresa el martes 22 de septiembre* en Kumo (Plaza Cotorreo) con los mismos rollos de siempre y esa misma promo que amás.\n\n" +
            "Mientras tanto, si te agarran ganas de venir esta semana:\n" +
            "🌮 *Lunes* – 2x1 Tacos al Pastor\n" +
            "🌮 *Miércoles* – 2x1 Quesabirrias\n" +
            "🍔 *Jueves* – 3x2 Hamburguesas Pits\n" +
            "🍽️ *L a V* – Menú Ejecutivo ₡3.800 (11:30 am a 2 pm)\n\n" +
            "¿Querés que te aparte mesa para el martes 22 desde ya? Contame para cuántos."
          );
          logEvent("sushi_pausa_info_sent", { from, text_preview: (text || "").slice(0, 60) });
          return res.sendStatus(200);
        }

        await sendWatiMessage(from,
          getSushi2x1Text() +
          "\n\n👉 Escribí *menú* para ver la carta completa y armar tu pedido."
        );
        logEvent("sushi_2x1_info_sent", { from, text_preview: (text || "").slice(0, 60) });
        return res.sendStatus(200);
      }
    }

    const hasHumanHandoff = isHandoffActive(from);
    const hasActiveFlow = hasActiveUserFlow(userState[from], profile);
    const matchedFlowIntent = matchesCurrentFlowIntent(text);
    const routeDecision = routeMessage(text, hasHumanHandoff, hasActiveFlow, matchedFlowIntent);

    if (routeDecision.route === "human") {
      return res.sendStatus(200);
    }

    if (routeDecision.route === "candidate_for_ai" && !hasActiveFlow && containsBlockedAIIntent(text)) {
      logEvent("ai_blocked_intent_routed_to_menu", { from, text_preview: (text || "").slice(0, 60) });
      await sendWatiMessage(from, "Para ayudarte con información exacta, elegí una opción del menú 👇\n\n1️⃣ 🍽️ Comer en Plaza Cotorreo\n2️⃣ 🎾 Jugar pádel en Alpadel\n3️⃣ 👤 Hablar con un asesor");
      return res.sendStatus(200);
    }

    if (routeDecision.route === "candidate_for_ai" && !hasActiveFlow) {
      try {
        console.log("AI candidate:", text);
        logEvent("ai_fallback_triggered", {
          from,
          state: userState[from],
          text_preview: (text || "").slice(0, 80)
        });

        // F1.6 — Pasamos contexto dinámico calculado en código (no en prompt)
        // para que la IA tenga la promo del día, el estado abierto/cerrado
        // y el día actual exactos. Esto previene alucinaciones sobre promos.
        const schedule = getPlazaSchedule();
        const diaSemana = new Date().toLocaleDateString("es-CR", {
          weekday: "long",
          timeZone: "America/Costa_Rica"
        });
        // F1.11 — El catálogo se busca en código, no en el prompt. Lo que
        // salga de acá va arriba del contexto para que la IA no tenga que
        // encontrarlo entre 115 renglones de menú.
        const platosDelMensaje = platillos().buscarPlatillos(text);
        if (platosDelMensaje.length) {
          logEvent("platillos_detectados", {
            from,
            platillos: platosDelMensaje.map((p) => p.nombre)
          });
        }

        let aiReply = await getSimpleAIReply(text, {
          diaSemana,
          plazaAbierto: schedule.isOpen,
          // Un día cerrado no tiene promo que ofrecer.
          promoDelDia: schedule.cerradoTodoElDia ? "" : getPromoDelDia(),
          avisosHorario: horarioEspecial.avisosProximos(),
          // Lista cerrada de rollos del 2x1. Va como contexto para que la IA
          // nunca invente cuáles aplican si la pregunta se le escapa al
          // interceptor F1.10.
          sushis2x1: SUSHIS_2X1,
          platillosConfirmados: platillos().contextoPlatillos(platosDelMensaje)
        });

        // ================================
        // FIESTAS POR IA — la red para "las mil formas"
        //
        // Las keywords del bloque de fiestas cubren lo común, pero nadie
        // puede listar todas las maneras de pedir una fiesta. Para eso ya
        // está la IA: si clasificó el mensaje como fiesta, suelta el
        // marcador [[FIESTA]] y su respuesta NO sale — arrancamos la
        // cotización igual que si hubiera caído por keyword.
        // ================================
        if (typeof aiReply === "string" && aiReply.includes("[[FIESTA]]")) {
          try {
            const __fiestaIA = await require("./services/fiestasHandler").handle({
              from, rawText, profile, continuar: false, forzar: true, redis,
              sendWatiMessage, notifyHandoffAlert, logEvent,
            });
            if (__fiestaIA?.handled) {
              userState[from] = __fiestaIA.dentro ? "FIESTA_FLUJO" : "MENU_PRINCIPAL";
              await resetFallbackStreak(from);
              logEvent("fiesta_por_ia", { from, text_preview: (text || "").slice(0, 80) });
              return res.sendStatus(200);
            }
          } catch (e) {
            console.log("⚠️ fiesta via IA:", e?.message);
          }
          // Si el handler no pudo, el marcador JAMÁS debe salirle al cliente.
          aiReply = "🎈 ¡Con gusto le armamos la fiesta! Mirá los paquetes y precios acá:\n\n" +
            "👉 https://fiestas.grupocotorreo.com\n\n" +
            "Si preferís que te atienda una persona, escribí *asesor*.";
        }

        // Fallback escalado: si la IA soltó la frase de escape, contar. A la
        // segunda seguida no la repetimos — pasamos el chat a un humano.
        if (esFraseDeEscape(aiReply)) {
          const streak = await bumpFallbackStreak(from);

          if (streak >= FALLBACK_ESCALA_EN) {
            const handoff = getUserHandoff(from);
            handoff.active = true;
            handoff.until = Date.now() + HANDOFF_DURATION_MS;
            handoff.notified = true;
            saveHandoffState();
            await resetFallbackStreak(from);

            await sendWatiMessage(from, FALLBACK_ESCALADO_MESSAGE);

            notifyHandoffAlert({
              reason: "🤖 Bot sin respuesta (2 seguidas)",
              clientPhone: from,
              clientName: profile.name,
              originalText: rawText
            }).catch(e => console.log("alert error:", e?.message));

            logEvent("fallback_escalated", {
              from,
              streak,
              text_preview: (text || "").slice(0, 80)
            });

            return res.sendStatus(200);
          }
        } else {
          // El bot sí supo responder — la racha vuelve a cero.
          await resetFallbackStreak(from);
        }

        // La promo va sólo cuando el bot SÍ resolvió. Si acabamos de decirle
        // "no lo tengo a mano" o de pasarlo a un humano, meterle una promo
        // encima queda mal — primero se resuelve, después se vende.
        // F1.11 — Último filtro. Si la IA igual negó un platillo que sí
        // vendemos, su respuesta NO sale: mandamos la armada desde el
        // catálogo. Es el caso que nos costó la venta de Daya el 27-sep.
        let respuestaFinal = aiReply;
        if (platillos().niegaPlatilloReal(aiReply, platosDelMensaje)) {
          respuestaFinal = platillos().respuestaPlatillos(platosDelMensaje);
          logEvent("negacion_falsa_corregida", {
            from,
            platillos: platosDelMensaje.map((p) => p.nombre),
            respuesta_ia: String(aiReply).slice(0, 160)
          });
          console.log("[F1.11] IA negó platillo real, respuesta reemplazada:",
                      platosDelMensaje.map((p) => p.nombre).join(", "));
        }

        const colaIA = esFraseDeEscape(respuestaFinal) ? "" : await getPromoCola(from, "comida");
        await sendWatiMessage(from, respuestaFinal + colaIA);

        return res.sendStatus(200);
      } catch (error) {
        console.error("AI error:", error.message);

        await sendWatiMessage(from,
          "No te entendí 🤔 ¿Era sobre comida, reservar o hablar con alguien?\n\n1️⃣ 🍽️ Comer en Plaza Cotorreo\n2️⃣ 🎾 Jugar pádel en Alpadel\n3️⃣ 👤 Hablar con un asesor"
        );

        return res.sendStatus(200);
      }
    }

    // ================================
    // COMANDOS GLOBALES
    // ================================
    if (["menu", "menú", "inicio", "hola", "0"].includes(text)) {
      userState[from] = "MENU_PRINCIPAL";
      await sendMenuPrincipal(from, profile.name);
      return res.sendStatus(200);
    }

    if (text === "asesor") {
      userState[from] = "ASESOR";
      await sendWatiMessage(from, ASESOR_TEXT);
      notifyHandoffAlert({
        reason: "👤 Asesor solicitado",
        clientPhone: from,
        clientName: profile.name,
        originalText: rawText
      }).catch(e => console.log("alert error:", e?.message));
      return res.sendStatus(200);
    }

    if (text === "carrito") {
      userState[from] = "VIEW_CART";
      await sendWatiMessage(from, getCartText(getUserCart(from)));
      return res.sendStatus(200);
    }

    if (text === "reservas") {
      userState[from] = "VIEW_RESERVATIONS";
      await sendWatiMessage(from, getReservationDetailsText(getUserReservation(from)));
      return res.sendStatus(200);
    }

    // ================================
    // MENU PRINCIPAL
    // ================================
    if (userState[from] === "MENU_PRINCIPAL") {
      if (text === "1") {
        userState[from] = "PLAZA_MENU";
        await sendWatiMessage(from, PLAZA_MENU_TEXT);
        return res.sendStatus(200);
      }
      if (text === "2") {
        userState[from] = "ALPADEL_MENU";
        await sendWatiMessage(from, ALPADEL_MENU_TEXT);
        return res.sendStatus(200);
      }
      if (text === "3") {
        userState[from] = "ASESOR";
        await sendWatiMessage(from, ASESOR_TEXT);
        notifyHandoffAlert({
          reason: "👤 Asesor solicitado",
          clientPhone: from,
          clientName: profile.name,
          originalText: rawText
        }).catch(e => console.log("alert error:", e?.message));
        return res.sendStatus(200);
      }
      if (text === "4") {
        userState[from] = "VIEW_RESERVATIONS";
        await sendWatiMessage(from, getReservationDetailsText(getUserReservation(from)));
        return res.sendStatus(200);
      }

      await sendMenuPrincipal(from, profile.name);
      return res.sendStatus(200);
    }

    // ================================
    // PLAZA COTORREO MENU
    // ================================
    if (userState[from] === "PLAZA_MENU") {
      if (text === "1") {
        // A — Carrito quitado (2026-05-16). El cliente ve el menú completo
        // en Linktree. F1.6 (2026-05-17): ya NO activamos handoff automático
        // aquí. Mandamos el link y dejamos que el cliente decida si quiere
        // hablar con un humano (escribiendo "asesor").
        const firstNamePedido = (profile.name || "").split(" ")[0];
        userState[from] = "MENU_PRINCIPAL";

        await sendWatiMessage(from,
          `🍽️ ¡Dale, ${firstNamePedido}! Acá tenés el menú completo:\n\n` +
          `👉 ${PLAZA_MENU_LINK}\n\n` +
          `Si querés hacer tu pedido con un asesor, escribí *asesor* y te ponemos en contacto.\n\n` +
          `Si querés saber precios o ver opciones, preguntame nomás.`
        );
        logEvent("menu_link_sent", { from, source: "plaza_menu_option_1" });
        return res.sendStatus(200);
      }

      if (text === "2") {
        userState[from] = "PLAZA_PROMOCIONES";
        await sendWatiMessage(from, "🎉 Promociones Plaza Cotorreo\n\n📅 Lunes a jueves (Plaza Cotorreo y Plaza Encuentro):\n• Lunes: 2x1 Tacos al Pastor (compra 4, lleva 8)\n• Martes: 2x1 Sushi (compra 1 rollo, lleva 2) — aplica en 6 rollos, escribí *cuáles sushis*\n• Miércoles: 2x1 Quesabirrias (compra 5, lleva 10)\n• Jueves: 3x2 Hamburguesas (compra 2, lleva 3)\n\n🍳 Desayuno + Pádel Domingo y L-V: ₡20.000\n(8am-12md, 1h cancha dobles + 4 desayunos + palas y bolas)\n\n🎾 Pádel + Bebidas L-V 4pm-10pm\n(dobles 4 bebidas / singles 2 bebidas)\n\n🍺 Baldazo Nacional Viernes: ₡6.000\n(6 cervezas Nacional)\n\n🍽️ Almuerzo Ejecutivo L-V 11:30am-2pm: ₡3.800\n\n🏆 Cotorreo Rewards: ₡10.000 = 1 sello, 20 sellos = ₡15.000\n(primer registro: 1 bebida por mesa)\n\n9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal");        return res.sendStatus(200);
      }

      if (text === "3") {
        userState[from] = "PLAZA_HORARIOS"
        await sendWatiMessage(from, "⏰ Horarios Plaza Cotorreo\n\n🗓️ Lunes a jueves: 11:00 am – 10:00 pm\n🗓️ Viernes y sábado: 11:00 am – 12:00 md\n🗓️ Domingo: 9:00 am – 10:00 pm" + getHorarioEspecialCola() + "\n\n9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "4") {
        userState[from] = "PLAZA_UBICACION";
        await sendWatiMessage(from, "📍 Ubicación Plaza Cotorreo\n\nTe compartimos la ubicación exacta: https://maps.app.goo.gl/9GcpyAffmQFQU61u9\n¡Te esperamos! 🙌\n\n9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "5") {
        userState[from] = "RESERVA_NOMBRE";
        const draft = startReservation(from, "Plaza Cotorreo", "Tipo de mesa", "ej: Planta Baja, Planta Alta", "PLAZA_MENU");
        await sendWatiMessage(from, `¡Genial! Reservemos en ${draft.location}.\nNombre para la reserva:`);
        return res.sendStatus(200);
      }

      if (text === "6") {
        userState[from] = "PLAZA_PAQUETES";
        await sendWatiMessage(
          from,
          "🎈 Paquetes para fiestas Plaza Cotorreo\n\n" +
          "Paquetes, precios y qué incluye cada uno:\n" +
          "https://fiestas.grupocotorreo.com\n\n" +
          "Celebra con nosotros. Pregunta por opciones y precios. 🎉\n\n" +
          "9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal"
        );
        return res.sendStatus(200);
      }

      if (text === "9" || text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, PLAZA_MENU_TEXT);
      return res.sendStatus(200);
    }

    // ================================
    // PLAZA COTORREO CATEGORIES
    // ================================
    if (userState[from] === "PLAZA_MENU_CATEGORIES") {
      if (text === "9") {
        userState[from] = "PLAZA_MENU";
        await sendWatiMessage(from, PLAZA_MENU_TEXT);
        return res.sendStatus(200);
      }
      if (text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      const choice = parseInt(text, 10);
      if (!Number.isNaN(choice)) {
        const category = PLAZA_MENU_CATEGORIES.find((e) => e.number === choice);
        if (category) {
          userState[from] = category.key;
          getUserMeta(from).lastCategory = category.key;
          await sendWatiMessage(from, getCategoryText(category.key, getUserCart(from).length > 0));
          return res.sendStatus(200);
        }
      }

      await sendWatiMessage(from, getPlazaCategoriesText());
      return res.sendStatus(200);
    }

    // ================================
    // PLAZA COTORREO CATEGORY ITEMS
    // ================================
    if (userState[from].startsWith("CAT_")) {
      if (text === "carrito" && getUserCart(from).length > 0) {
        userState[from] = "VIEW_CART";
        await sendWatiMessage(from, getCartText(getUserCart(from)));
        return res.sendStatus(200);
      }

      if (text === "9") {
        userState[from] = "PLAZA_MENU_CATEGORIES";
        await sendWatiMessage(from, getPlazaCategoriesText());
        return res.sendStatus(200);
      }

      if (text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      const category = getCategoryByKey(userState[from]);
      if (!category) {
        userState[from] = "PLAZA_MENU_CATEGORIES";
        await sendWatiMessage(from, getPlazaCategoriesText());
        return res.sendStatus(200);
      }

      const itemNumber = parseInt(text, 10);
      const itemIndex = Number.isNaN(itemNumber) ? -1 : getItemIndexFromChoice(itemNumber);

      if (itemIndex >= 0 && itemIndex < category.items.length) {
        const cart = getUserCart(from);
        const item = category.items[itemIndex];
        addItemToCart(cart, item);
        userState[from] = "CART_ACTION";
        getUserMeta(from).lastCategory = category.key;

        await sendWatiMessage(
          from,
          "¡Listo! Agregamos a tu carrito:\n" +
          `${item.name} - ${formatCRC(item.price)}\n\n` +
          "⚠️ El costo mencionado no incluye Express y empaque.\n\n" +
          "1 Seguir viendo el menú\n" +
          "2 Ver carrito\n" +
          "3 Pagar ahora\n" +
          "9 Volver al menú anterior\n" +
          "0 Volver al menú principal"
        );
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, getCategoryText(category.key, getUserCart(from).length > 0));
      return res.sendStatus(200);
    }

    // ================================
    // CARRITO - ACCION DESPUES DE AGREGAR
    // ================================
    if (userState[from] === "CART_ACTION") {
      if (text === "1") {
        userState[from] = "PLAZA_MENU_CATEGORIES";
        await sendWatiMessage(from, getPlazaCategoriesText());
        return res.sendStatus(200);
      }

      if (text === "2") {
        userState[from] = "VIEW_CART";
        await sendWatiMessage(from, getCartText(getUserCart(from)));
        return res.sendStatus(200);
      }

      if (text === "3") {
        const meta = getUserMeta(from);
        meta.orderDelivery = null;
        meta.orderPayment = null;
        meta.orderFlowOrigin = "CART_ACTION";
        userState[from] = "ORDER_DELIVERY";
        await sendWatiMessage(from, "¿Como deseas recibir tu pedido?\n1 🚚 Express\n2 🏪 Recoger en restaurante\n\n9 Volver al menú anterior\n0 Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "9") {
        userState[from] = "PLAZA_MENU_CATEGORIES";
        await sendWatiMessage(from, getPlazaCategoriesText());
        return res.sendStatus(200);
      }

      if (text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, "¿Qué deseas hacer ahora?\n1 Seguir viendo el menú\n2 Ver carrito\n3 Pagar ahora\n9 Volver al menú anterior\n0 Volver al menú principal");
      return res.sendStatus(200);
    }

    // ================================
    // VER CARRITO
    // ================================
    if (userState[from] === "VIEW_CART") {
      const cart = getUserCart(from);

      if (text === "1") {
        const meta = getUserMeta(from);
        meta.orderDelivery = null;
        meta.orderPayment = null;
        meta.orderFlowOrigin = "VIEW_CART";
        userState[from] = "ORDER_DELIVERY";
        await sendWatiMessage(from, "¿Como deseas recibir tu pedido?\n1 🚚 Express\n2 🏪 Recoger en restaurante\n\n9 Volver al menú anterior\n0 Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "2") {
        cart.length = 0;
        await sendWatiMessage(from, "Listo, tu carrito quedó en cero. ¿Te muestro el menú? 😋\n\n9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "9") {
        userState[from] = "PLAZA_MENU_CATEGORIES";
        await sendWatiMessage(from, getPlazaCategoriesText());
        return res.sendStatus(200);
      }

      if (text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, getCartText(cart));
      return res.sendStatus(200);
    }

    // ================================
    // ENTREGA Y PAGO
    // ================================
    if (userState[from] === "ORDER_DELIVERY") {
      if (text === "9") {
        const origin = getUserMeta(from).orderFlowOrigin;
        if (origin === "CART_ACTION") {
          userState[from] = "CART_ACTION";
          await sendWatiMessage(from, "¿Qué deseas hacer ahora?\n1 Seguir viendo el menú\n2 Ver carrito\n3 Pagar ahora\n9 Volver al menú anterior\n0 Volver al menú principal");
          return res.sendStatus(200);
        }
        userState[from] = "VIEW_CART";
        await sendWatiMessage(from, getCartText(getUserCart(from)));
        return res.sendStatus(200);
      }

      if (text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      if (text === "1" || text === "express") {
        getUserMeta(from).orderDelivery = "Express";
        userState[from] = "ORDER_PAYMENT";
        await sendWatiMessage(from, "¿Metodo de pago?\n1 💵 Efectivo\n2 💳 Tarjeta\n3 📲 SINPE\n\n9 Volver al menú anterior\n0 Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "2" || text === "recoger" || text === "retiro") {
        getUserMeta(from).orderDelivery = "Recoger en restaurante";
        userState[from] = "ORDER_PAYMENT";
        await sendWatiMessage(from, "¿Metodo de pago?\n1 💵 Efectivo\n2 💳 Tarjeta\n3 📲 SINPE\n\n9 Volver al menú anterior\n0 Volver al menú principal");
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, "Por favor elige una opcion:\n1 🚚 Express\n2 🏪 Recoger en restaurante\n\n9 Volver al menú anterior\n0 Volver al menú principal");
      return res.sendStatus(200);
    }

    if (userState[from] === "ORDER_PAYMENT") {
      if (text === "9") {
        userState[from] = "ORDER_DELIVERY";
        await sendWatiMessage(from, "¿Como deseas recibir tu pedido?\n1 🚚 Express\n2 🏪 Recoger en restaurante\n\n9 Volver al menú anterior\n0 Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      if (text === "1" || text === "efectivo") {
        getUserMeta(from).orderPayment = "Efectivo";
        userState[from] = "CHECKOUT";
        await sendWatiMessage(from, getCheckoutText(from, getUserCart(from)));
        return res.sendStatus(200);
      }

      if (text === "2" || text === "tarjeta") {
        getUserMeta(from).orderPayment = "Tarjeta";
        userState[from] = "CHECKOUT";
        await sendWatiMessage(from, getCheckoutText(from, getUserCart(from)));
        return res.sendStatus(200);
      }

      if (text === "3" || text === "sinpe") {
        getUserMeta(from).orderPayment = "SINPE";
        userState[from] = "CHECKOUT";
        await sendWatiMessage(from, getCheckoutText(from, getUserCart(from)));
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, "Por favor elige una opcion:\n1 💵 Efectivo\n2 💳 Tarjeta\n3 📲 SINPE\n\n9 Volver al menú anterior\n0 Volver al menú principal");
      return res.sendStatus(200);
    }

    // ================================
    // CHECKOUT
    // ================================
    if (userState[from] === "CHECKOUT") {
      const cart = getUserCart(from);

      if (text === "1") {
        const summaryLines = cart.map((item, index) => {
          const subtotal = item.price * item.quantity;
          return `✅ ${index + 1}. ${item.name} x${item.quantity} - ${formatCRC(subtotal)}`;
        });

        const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
        const meta = getUserMeta(from);
        const delivery = meta?.orderDelivery ? `\n🚚 Entrega: ${meta.orderDelivery}` : "";
        const payment  = meta?.orderPayment  ? `\n💰 Pago: ${meta.orderPayment}` : "";
        const summaryText = summaryLines.length
          ? `\n🧾 Detalle de tu pedido:\n${summaryLines.join("\n")}\n\n💳 Total: ${formatCRC(total)}${delivery}${payment}\n`
          : "";

        cart.length = 0;
        userState[from] = "MENU_PRINCIPAL";

        const who = profile.name ? `, ${profile.name}` : "";
        await sendWatiMessage(
          from,
          `¡Pedido confirmado${who}! 🙌${summaryText}\nEl costo mencionado no incluye Express y empaque.\nGracias por elegirnos. En breve te contactamos para coordinar.\n\n9 Volver al menú anterior\n0 Volver al menú principal`
        );
        return res.sendStatus(200);
      }

      if (text === "2") {
        userState[from] = "VIEW_CART";
        await sendWatiMessage(from, getCartText(cart));
        return res.sendStatus(200);
      }

      if (text === "9") {
        userState[from] = "ORDER_PAYMENT";
        await sendWatiMessage(from, "¿Metodo de pago?\n1 💵 Efectivo\n2 💳 Tarjeta\n3 📲 SINPE\n\n9 Volver al menú anterior\n0 Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, getCheckoutText(from, cart));
      return res.sendStatus(200);
    }

    // ================================
    // ALPADEL RESERVA OPCION
    // ================================
    if (userState[from] === "ALPADEL_RESERVA_OPCION") {
      if (text === "1") {
        userState[from] = "RESERVA_NOMBRE";
        const draft = startReservation(from, "Alpadel", "Tipo de cancha", "ej: singles, dobles", "ALPADEL_MENU");
        await sendWatiMessage(from, `¡Perfecto! Reservemos en ${draft.location}.\nNombre para la reserva:`);
        return res.sendStatus(200);
      }

      if (text === "2") {
        await sendWatiMessage(
          from,
          `Reserva en Playtomic aquí:\n${PLAYTOMIC_LINK}\n\n` +
          "Si quieres reservar con nosotros, responde 1.\n\n" +
          "9️⃣ Volver al menú anterior\n" +
          "0️⃣ Volver al menú principal"
        );
        return res.sendStatus(200);
      }

      if (text === "9") {
        userState[from] = "ALPADEL_MENU";
        await sendWatiMessage(from, ALPADEL_MENU_TEXT);
        return res.sendStatus(200);
      }

      if (text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, "¿Cómo quieres reservar?\n1 ✅ Reservar con nosotros\n2 🌐 Reservar por Playtomic\n\n9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal");
      return res.sendStatus(200);
    }

    // ================================
    // RESERVA NOMBRE
    // ================================
    if (userState[from] === "RESERVA_NOMBRE") {
      if (text === "9") {
        await sendWatiMessage(from, getReservationExitText(from, profile));
        return res.sendStatus(200);
      }

      if (text === "0") {
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      if (!rawText.trim()) {
        await sendWatiMessage(from, "Nombre para la reserva:");
        return res.sendStatus(200);
      }

      const draft = getReservationDraft(from);
      draft.name = rawText.trim();
      userState[from] = "RESERVA_TIPO";
      await sendWatiMessage(from, `¡Genial! Reservemos en ${draft.location}.\n${draft.kindLabel} (${draft.kindExample}):`);
      return res.sendStatus(200);
    }

    // ================================
    // RESERVAS GUIADAS
    // ================================
    if (userState[from] === "RESERVA_TIPO") {
      if (text === "9") {
        await sendWatiMessage(from, getReservationExitText(from, profile));
        return res.sendStatus(200);
      }

      if (text === "0") {
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      const draft = getReservationDraft(from);
      if (!rawText.trim()) {
        await sendWatiMessage(from, `¡Genial! Reservemos en ${draft.location}.\n${draft.kindLabel} (${draft.kindExample}):`);
        return res.sendStatus(200);
      }

      draft.type = rawText.trim();
      
      if (draft.location === "Alpadel") {
        userState[from] = "RESERVA_DURACION";
        await sendWatiMessage(from, "¿Cuánto tiempo quieres la cancha? ⏱️ (ej: 1 hora, 1.5 horas, 2 horas)");
      } else {
        userState[from] = "RESERVA_PERSONAS";
        await sendWatiMessage(from, "¿Para cuántas personas es la reserva? 👥");
      }
      return res.sendStatus(200);
    }
if (userState[from] === "RESERVA_DURACION") {
      if (text === "9") {
        await sendWatiMessage(from, getReservationExitText(from, profile));
        return res.sendStatus(200);
      }

      if (text === "0") {
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      if (!rawText.trim()) {
        await sendWatiMessage(from, "¿Cuánto tiempo quieres la cancha? ⏱️ (ej: 1 hora, 1.5 horas, 2 horas)");
        return res.sendStatus(200);
      }

      const draft = getReservationDraft(from);
      draft.duration = rawText.trim();
      userState[from] = "RESERVA_PERSONAS";
      await sendWatiMessage(from, "¿Para cuántas personas es la reserva? 👥");
      return res.sendStatus(200);
    }
    if (userState[from] === "RESERVA_PERSONAS") {
      if (text === "9") {
        await sendWatiMessage(from, getReservationExitText(from, profile));
        return res.sendStatus(200);
      }

      if (text === "0") {
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      const count = parseInt(text, 10);
      if (Number.isNaN(count) || count < 1 || count > 20) {
        await sendWatiMessage(from, "Por favor ingresa un número válido (1-20).");
        return res.sendStatus(200);
      }

      const draft = getReservationDraft(from);
      draft.people = count;
      userState[from] = "RESERVA_FECHA";
      await sendWatiMessage(from, "¿Qué fecha prefieres? 📅 (ej: 15 de diciembre)");
      return res.sendStatus(200);
    }

    if (userState[from] === "RESERVA_FECHA") {
      if (text === "9") {
        await sendWatiMessage(from, getReservationExitText(from, profile));
        return res.sendStatus(200);
      }

      if (text === "0") {
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      if (!rawText.trim()) {
        await sendWatiMessage(from, "¿Qué fecha prefieres? 📅 (ej: 15 de diciembre)");
        return res.sendStatus(200);
      }

      const draft = getReservationDraft(from);
      draft.date = rawText.trim();
      userState[from] = "RESERVA_HORA";
      await sendWatiMessage(from, "¿A qué hora? ⏰ (ej: 7:00 PM)");
      return res.sendStatus(200);
    }

    if (userState[from] === "RESERVA_HORA") {
      if (text === "9") {
        await sendWatiMessage(from, getReservationExitText(from, profile));
        return res.sendStatus(200);
      }

      if (text === "0") {
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      if (!rawText.trim()) {
        await sendWatiMessage(from, "¿A qué hora? ⏰ (ej: 7:00 PM)");
        return res.sendStatus(200);
      }

      const draft = getReservationDraft(from);
      draft.time = rawText.trim();
      userState[from] = "RESERVA_TELEFONO";
      await sendWatiMessage(from, "Teléfono de contacto para confirmar: 📱");
      return res.sendStatus(200);
    }

    if (userState[from] === "RESERVA_TELEFONO") {
      if (text === "9") {
        await sendWatiMessage(from, getReservationExitText(from, profile));
        return res.sendStatus(200);
      }

      if (text === "0") {
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      if (!rawText.trim()) {
        await sendWatiMessage(from, "Teléfono de contacto para confirmar: 📱");
        return res.sendStatus(200);
      }

      const draft = getReservationDraft(from);
      draft.phone = rawText.trim();
      userState[from] = "RESERVA_CONFIRMAR";

      const summary = getReservationSummary({ ...draft, name: draft.name });
      await sendWatiMessage(from, "Por favor confirma tu reserva: ✅\n\n" + summary + "\n\n1 Confirmar\n2 Cancelar");
      return res.sendStatus(200);
    }

    if (userState[from] === "RESERVA_CONFIRMAR") {
      if (text === "1") {
        const draft = getReservationDraft(from);
        const reservationName = draft.name;
        const reservationId = "RES" + Date.now().toString().slice(-6);

        userReservations[from] = {
          id: reservationId,
          location: draft.location,
          kindLabel: draft.kindLabel,
          type: draft.type,
          people: draft.people,
          date: draft.date,
          time: draft.time,
          phone: draft.phone,
          name: draft.name
        };

        let notificationMessage = 
          `🔔 Nueva solicitud de reserva\n\n` +
          `📍 Lugar: ${draft.location}\n` +
          `👤 Nombre: ${draft.name}\n` +
          `${draft.kindLabel}: ${draft.type}\n` +
          `👥 Personas: ${draft.people}\n` +
          `📅 Fecha: ${draft.date}\n` +
          `⏰ Hora: ${draft.time}\n` +
          `📱 Teléfono: ${draft.phone}\n` +
          `💬 Cliente WhatsApp: ${from}`;
        
        await sendWatiMessage("50663038030", notificationMessage);
        let notificationAlpadel =
          `🔔 Nueva solicitud de reserva\n\n` +
          `📍 Lugar: ${draft.location}\n` +
          `👤 Nombre: ${draft.name}\n` +
          `${draft.kindLabel}: ${draft.type}\n` +
          `👥 Personas: ${draft.people}\n` +
          `📅 Fecha: ${draft.date}\n` +
          `⏰ Hora: ${draft.time}\n` +
          `📱 Teléfono: ${draft.phone}\n` +
          `💬 Cliente WhatsApp: ${from}`;
        
        await sendWatiMessage("50663038030", notificationAlpadel);
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";

        const who = reservationName ? `, ${reservationName}` : "";
        await sendWatiMessage(
          from,
`✅ ¡Gracias${who}! Recibimos tu solicitud de reserva.\nUn asesor te contactará pronto para confirmar disponibilidad.\nNúmero de solicitud: ${reservationId}\n\n9 Volver al menú anterior\n0 Volver al menú principal`        );
        return res.sendStatus(200);
      }

      if (text === "2" || text === "9") {
        const exitText = getReservationExitText(from, profile);
        await sendWatiMessage(from, "Reserva cancelada. Si deseas, podemos agendar otra. 🙌\n\n" + exitText);
        return res.sendStatus(200);
      }

      if (text === "0") {
        clearReservationDraft(from);
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      const draft = getReservationDraft(from);
      const summary = getReservationSummary({ ...draft, name: draft.name });
      await sendWatiMessage(from, "Por favor confirma tu reserva: ✅\n\n" + summary + "\n\n1 Confirmar\n2 Cancelar");
      return res.sendStatus(200);
    }

    // ================================
    // CONSULTA DE RESERVAS
    // ================================
    if (userState[from] === "VIEW_RESERVATIONS") {
      if (text === "9" || text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, getReservationDetailsText(getUserReservation(from)));
      return res.sendStatus(200);
    }

    // ================================
    // SUBMENÚS PLAZA
    // ================================
    if (userState[from].startsWith("PLAZA_") && text === "9") {
      userState[from] = "PLAZA_MENU";
      await sendWatiMessage(from, PLAZA_MENU_TEXT);
      return res.sendStatus(200);
    }

    // ================================
    // ALPADEL MENU
    // ================================
    if (userState[from] === "ALPADEL_MENU") {
      if (text === "1") {
        userState[from] = "ALPADEL_PRECIOS";
        await sendWatiMessage(from, `💰 Precios Alpadel

🕖 7am – 3pm
- Dobles: ₡6.000
- Singles: ₡4.000

🕓 4pm – 10pm
- Dobles: ₡12.000
- Singles: ₡6.000

☀️ Domingos: ₡6.000 todo el día

⏰ Horario de canchas:
- Lunes a domingo: 7:00 am – 10:00 pm${getHorarioEspecialCola()}

📌 Para reservar, vuelve y elige "Reservar".

9️⃣ Volver al menú anterior
0️⃣ Volver al menú principal`);
        return res.sendStatus(200);
      }

      if (text === "2") {
        userState[from] = "ALPADEL_RESERVA_OPCION";
        await sendWatiMessage(from, "¿Cómo quieres reservar? 🎾\n\n" +
          "1 ✅ Reservar con nosotros\n" +
          "2 🌐 Reservar por Playtomic\n\n" +
          "9️⃣ Volver al menú anterior\n" +
          "0️⃣ Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "3") {
        userState[from] = "ALPADEL_CLASES";
        await sendWatiMessage(from, "🎾 Clases de pádel con Fran Sanchez\n\n" +
          "Lleva tu juego al siguiente nivel con nuestro único entrenador: Fran Sanchez. 💪\n" +
          "Escríbele directo y agenda tu clase:\n\n" +
          "📲 WhatsApp: https://wa.me/50683436583\n" +
          "📞 Teléfono: 63038030\n\n" +
          "9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "4") {
        userState[from] = "ALPADEL_PROMOCIONES";
        await sendWatiMessage(from, "🎾 Promociones en Alpadel\n\n" +
          "🎂 Cumpleañero del mes\n" +
          "• El cumpleañero juega GRATIS durante su mes\n" +
          "• Presenta identificación\n\n" +
          "🏢 Empresas y colegios\n" +
          "• 50% de descuento\n" +
          "• Aplica para grupos de 4\n\n" +
          "🎫 Miembros ASTEC\n" +
          "• 20% de descuento\n" +
          "• Membresía activa\n\n" +
          "🎁 Padelband gratis\n" +
          "• SIN costo (sujeto a disponibilidad)\n\n" +
          "👨‍👩‍👧‍👦 Domingo familiar o de amigos\n" +
          "• ₡6,000 todo el día\n" +
          "• Sin importar la hora\n\n" +
          "9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "5") {
        userState[from] = "ALPADEL_PAQUETES";
        await sendWatiMessage(from, "🎈 Paquetes para fiestas Alpadel\n\n" +
          "Paquetes, precios y qué incluye cada uno:\n" +
          "https://fiestas.grupocotorreo.com\n\n" +
          "Arma tu evento con cancha incluida. Consúltanos. 🎉\n\n" +
          "9️⃣ Volver al menú anterior\n0️⃣ Volver al menú principal");
        return res.sendStatus(200);
      }

      if (text === "9" || text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      await sendWatiMessage(from, ALPADEL_MENU_TEXT);
      return res.sendStatus(200);
    }

    // ================================
    // SUBMENÚS ALPADEL
    // ================================
    if (userState[from].startsWith("ALPADEL_") && text === "9") {
      userState[from] = "ALPADEL_MENU";
      await sendWatiMessage(from, ALPADEL_MENU_TEXT);
      return res.sendStatus(200);
    }

    // ================================
    // ASESOR
    // ================================
    if (userState[from] === "ASESOR") {
      if (text === "9" || text === "0") {
        userState[from] = "MENU_PRINCIPAL";
        await sendMenuPrincipal(from, profile.name);
        return res.sendStatus(200);
      }

      return res.sendStatus(200);
    }
    // ================================
    // FALLBACK ABSOLUTO
    // ================================
    // Red de seguridad: FIESTA_FLUJO es un estado sin bloque propio en la
    // máquina de estados. Si un mensaje llegó hasta acá estando en ese
    // estado (una nota de voz, un sticker, o un error del handler), el
    // cliente quedaría pegado. Lo soltamos antes de mandarlo al menú.
    if (userState[from] === "FIESTA_FLUJO") {
      logEvent("fiesta_flujo_rescatado", {
        from,
        text_preview: (rawText || "").slice(0, 60)
      });
      // El borrador vive en Redis, no en userState: si no lo borramos acá, el
      // próximo mensaje del cliente lo vuelve a meter al flujo de fiestas
      // aunque acabe de ver el menú principal.
      try {
        await require("./services/fiestasHandler").soltar(redis, from);
      } catch (e) {
        console.log("⚠️ fiestas: soltar", e?.message);
      }
    }
    userState[from] = "MENU_PRINCIPAL";
    let messageText = getMenuPrincipalText(profile.name);

    if (!messageText || !messageText.trim()) {
      messageText = "✅ TEST FINAL: el bot recibe y envía mensajes correctamente.";
    }

    await sendWatiMessage(from, messageText);
    return res.sendStatus(200);

  } catch (err) {
    console.log("❌ Error en webhook /whatsapp:", err?.stack || err);
    return res.sendStatus(200);
  }
}

app.post("/whatsapp", whatsappHandler);

// Healthcheck útil para Render
app.get("/tomar/:numero", (req, res) => {
  const numero = req.params.numero;
  const handoff = getUserHandoff(numero);
  handoff.active = true;
  handoff.until = Date.now() + HANDOFF_DURATION_MS;
  handoff.notified = false;
  saveHandoffState();
  res.send("✅ Bot silenciado para " + numero + " por 45 minutos.");
});

app.get("/liberar/:numero", (req, res) => {
  const numero = req.params.numero;
  clearUserHandoff(numero);
  res.send("✅ Bot reactivado para " + numero);
});

// Reset MASIVO de handoff activo — desbloquea todos los clientes que quedaron
// mudos por el bug del handoff loop. Protegido con token para evitar abuso.
app.get("/liberar-todos", async (req, res) => {
  const token = req.query.token;
  const expected = process.env.ADMIN_RESET_TOKEN || "MAR2103-reset-all";
  if (token !== expected) {
    return res.status(401).send("Token invalido. Usar ?token=...");
  }
  const activos = Object.keys(userHandoff).filter(k => userHandoff[k]?.active);
  const total = activos.length;
  for (const numero of activos) {
    await clearUserHandoff(numero);
  }
  const detalle = activos.slice(0, 20).join(", ");
  res.send(`✅ Reseteados ${total} clientes con handoff activo.\n\nPrimeros 20:\n${detalle}`);
});

app.get("/reset/:numero", async (req, res) => {
  const numero = req.params.numero;
  delete userProfile[numero];
  delete userState[numero];
  delete userCart[numero];
  delete userMeta[numero];
  delete userReservations[numero];
  delete userReservationDraft[numero];
  await clearUserHandoff(numero);
  redis.del("user_profiles").catch(() => {});
  res.send("✅ Perfil resetado para " + numero);
});
// ================================
// DEMO EMBEBIBLE (para portafolio)
// El demo reusa el mismo handler /whatsapp pero con un sessionId fake
// y captura las respuestas en memoria en lugar de mandarlas a WATI.
// ================================

// Permitir CORS solo para los endpoints /demo (el portafolio vive en otro dominio)
app.use("/demo", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

// POST /demo/message → recibe { sessionId, text } y devuelve { replies: [...] }
// Invoca internamente el mismo handler que /whatsapp con un payload simulado.
app.post("/demo/message", async (req, res) => {
  try {
    const { sessionId, text } = req.body || {};
    if (!sessionId || typeof text !== "string") {
      return res.status(400).json({ error: "sessionId and text required" });
    }

    const fakeFrom = "demo:" + String(sessionId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);

    // Construir payload tipo WATI
    const fakeReq = {
      body: {
        waId: fakeFrom,
        text: text,
        senderName: "Visitante demo",
        timestamp: String(Math.floor(Date.now() / 1000)),
        id: fakeFrom + "_" + Date.now()
      }
    };
    const fakeRes = {
      statusCode: 200,
      sendStatus(code) { this.statusCode = code; return this; },
      status(code) { this.statusCode = code; return this; },
      json() { return this; },
      send() { return this; }
    };

    // Limpiar buffer previo antes de invocar
    if (demoSessions[fakeFrom]) demoSessions[fakeFrom].buffer = [];

    await whatsappHandler(fakeReq, fakeRes);

    // Drenar las respuestas que el handler "envió" (interceptadas)
    const replies = drainDemoBuffer(fakeFrom);

    return res.json({ replies });
  } catch (err) {
    console.log("❌ Error en /demo/message:", err?.stack || err);
    return res.status(500).json({ error: "internal_error" });
  }
});

// POST /demo/reset → limpia el estado del visitante (útil para "empezar de cero")
app.post("/demo/reset", (req, res) => {
  const { sessionId } = req.body || {};
  if (!sessionId) return res.status(400).json({ error: "sessionId required" });
  const fakeFrom = "demo:" + String(sessionId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  delete demoSessions[fakeFrom];
  delete userState[fakeFrom];
  delete userCart[fakeFrom];
  delete userMeta[fakeFrom];
  delete userProfile[fakeFrom];
  delete userReservations[fakeFrom];
  delete userReservationDraft[fakeFrom];
  delete userHandoff[fakeFrom];
  res.json({ ok: true });
});

// GET /demo → HTML del chat embebible
app.get("/demo", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(DEMO_HTML);
});

// HTML del chat — minimal, WhatsApp-style, mismo look que la simulación del portafolio
const DEMO_HTML = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Bot Grupo Cotorreo — Demo</title>
<style>
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f0eeea;height:100vh;display:flex;align-items:center;justify-content:center;padding:8px;-webkit-font-smoothing:antialiased}
  .phone{width:100%;max-width:420px;height:100%;max-height:640px;background:#111;border-radius:24px;padding:8px;box-shadow:0 8px 32px rgba(0,0,0,0.15);display:flex;flex-direction:column;overflow:hidden}
  .phone-inner{flex:1;background:#ece5dd;border-radius:18px;overflow:hidden;display:flex;flex-direction:column}
  .header{background:#075e54;padding:12px 14px;display:flex;align-items:center;gap:10px;color:#fff;flex-shrink:0}
  .avatar{width:36px;height:36px;border-radius:50%;background:#25d366;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:600;flex-shrink:0}
  .header-info{flex:1;min-width:0}
  .header-name{font-size:14px;font-weight:500}
  .header-status{font-size:11px;opacity:0.7}
  .reset-btn{background:rgba(255,255,255,0.15);color:#fff;border:none;border-radius:14px;padding:5px 10px;font-size:11px;cursor:pointer;font-family:inherit}
  .reset-btn:hover{background:rgba(255,255,255,0.25)}
  .chat{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:6px;background-image:linear-gradient(rgba(229,221,213,0.85),rgba(229,221,213,0.85)),url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='100' height='100'><circle cx='50' cy='50' r='1' fill='%23000' opacity='0.05'/></svg>")}
  .bubble{max-width:80%;padding:8px 11px;border-radius:8px;font-size:14px;line-height:1.4;word-wrap:break-word;white-space:pre-wrap;animation:fadeIn 0.18s ease}
  @keyframes fadeIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
  .bubble.user{align-self:flex-end;background:#dcf8c6;border-bottom-right-radius:2px;color:#111}
  .bubble.bot{align-self:flex-start;background:#fff;border-bottom-left-radius:2px;color:#111;box-shadow:0 1px 0.5px rgba(0,0,0,0.08)}
  .bubble.bot.template{background:#fff8e1;border-left:3px solid #f5c800}
  .buttons-block{align-self:flex-start;background:#fff;border-radius:8px;border-bottom-left-radius:2px;padding:10px;max-width:85%;display:flex;flex-direction:column;gap:6px;box-shadow:0 1px 0.5px rgba(0,0,0,0.08)}
  .buttons-block .body-text{font-size:14px;line-height:1.4;color:#111;white-space:pre-wrap;margin-bottom:4px}
  .btn-chip{background:#fff;border:1px solid #25d366;color:#25d366;padding:8px 12px;border-radius:6px;font-size:13px;font-weight:500;cursor:pointer;font-family:inherit;text-align:center}
  .btn-chip:hover{background:#25d366;color:#fff}
  .input-row{background:#f0f0f0;padding:8px 10px;display:flex;gap:8px;align-items:center;flex-shrink:0}
  .input-row input{flex:1;border:none;border-radius:20px;padding:9px 14px;font-size:14px;outline:none;background:#fff;font-family:inherit}
  .send-btn{background:#25d366;border:none;border-radius:50%;width:38px;height:38px;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;color:#fff}
  .send-btn:hover{background:#1ebe57}
  .typing{align-self:flex-start;display:flex;gap:3px;padding:10px 14px;background:#fff;border-radius:8px;border-bottom-left-radius:2px;box-shadow:0 1px 0.5px rgba(0,0,0,0.08)}
  .typing span{width:6px;height:6px;border-radius:50%;background:#888;animation:typing 1.2s ease-in-out infinite}
  .typing span:nth-child(2){animation-delay:0.2s}
  .typing span:nth-child(3){animation-delay:0.4s}
  @keyframes typing{0%,60%,100%{opacity:0.3;transform:scale(1)}30%{opacity:1;transform:scale(1.2)}}
  .demo-badge{position:absolute;top:14px;left:14px;background:rgba(0,0,0,0.55);color:#fff;font-size:10px;padding:3px 8px;border-radius:99px;font-weight:500;letter-spacing:0.05em;text-transform:uppercase;pointer-events:none;z-index:10}
</style>
</head>
<body>
<div class="demo-badge">Demo en vivo</div>
<div class="phone">
  <div class="phone-inner">
    <div class="header">
      <div class="avatar">GC</div>
      <div class="header-info">
        <div class="header-name">Grupo Cotorreo</div>
        <div class="header-status">demo del bot real</div>
      </div>
      <button class="reset-btn" onclick="resetChat()">Reiniciar</button>
    </div>
    <div class="chat" id="chat"></div>
    <div class="input-row">
      <input id="msg" type="text" placeholder="Escribe un mensaje..." onkeydown="if(event.key==='Enter')send()">
      <button class="send-btn" onclick="send()">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M2 21l21-9L2 3v7l15 2-15 2v7z"/></svg>
      </button>
    </div>
  </div>
</div>

<script>
const sessionId = "s" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36).slice(-4);
const chat = document.getElementById("chat");
const input = document.getElementById("msg");

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function formatBotText(s) {
  // Convertir *texto* en negrita y URLs en links
  let html = escapeHtml(s);
  html = html.replace(/\\*([^*\\n]+)\\*/g, "<strong>$1</strong>");
  html = html.replace(/(https?:\\/\\/[^\\s]+)/g, '<a href="$1" target="_blank" style="color:#1f7cff">$1</a>');
  return html;
}

function addUser(text) {
  const div = document.createElement("div");
  div.className = "bubble user";
  div.textContent = text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

function addBot(reply) {
  if (reply.type === "buttons") {
    const wrap = document.createElement("div");
    wrap.className = "buttons-block";
    if (reply.body) {
      const bt = document.createElement("div");
      bt.className = "body-text";
      bt.innerHTML = formatBotText(reply.body);
      wrap.appendChild(bt);
    }
    (reply.buttons || []).forEach(b => {
      const btn = document.createElement("button");
      btn.className = "btn-chip";
      btn.textContent = b.text;
      btn.onclick = () => sendText(b.text);
      wrap.appendChild(btn);
    });
    chat.appendChild(wrap);
  } else {
    const div = document.createElement("div");
    div.className = "bubble bot" + (reply.type === "template" ? " template" : "");
    div.innerHTML = formatBotText(reply.text || "");
    chat.appendChild(div);
  }
  chat.scrollTop = chat.scrollHeight;
}

function showTyping() {
  const t = document.createElement("div");
  t.className = "typing";
  t.id = "typing";
  t.innerHTML = "<span></span><span></span><span></span>";
  chat.appendChild(t);
  chat.scrollTop = chat.scrollHeight;
}

function hideTyping() {
  const t = document.getElementById("typing");
  if (t) t.remove();
}

async function send() {
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  sendText(text);
}

async function sendText(text) {
  addUser(text);
  showTyping();
  try {
    const r = await fetch("/demo/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, text })
    });
    const j = await r.json();
    hideTyping();
    (j.replies || []).forEach(addBot);
  } catch (e) {
    hideTyping();
    addBot({ type: "text", text: "⚠️ Sin conexión al servidor demo." });
  }
}

async function resetChat() {
  chat.innerHTML = "";
  try {
    await fetch("/demo/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId })
    });
  } catch (e) {}
  setTimeout(() => sendText("hola"), 200);
}

// Iniciar conversación
setTimeout(() => sendText("hola"), 400);
</script>
</body>
</html>`;

app.get("/", (req, res) => res.send("OK"));

// ================================
// ================================
// MUNDIAL 2026 — ENDPOINT + CRON DIARIO 7 PM CR
// ================================
const mundialBroadcast = require("./services/mundialBroadcast");

// Endpoint protegido para disparar oleada manualmente o via webhook externo
app.post("/cron/mundial-oleada", async (req, res) => {
  const token = req.query.token || req.headers["x-cron-token"];
  const expected = process.env.MUNDIAL_CRON_TOKEN || "MAR2103-mundial-cron";
  if (token !== expected) {
    return res.status(401).json({ error: "token invalido" });
  }
  const force = req.query.force === "true";
  const limit = req.query.limit ? parseInt(req.query.limit, 10) : null;
  console.log(`[Mundial] Trigger HTTP — force=${force} limit=${limit}`);
  try {
    const r = await mundialBroadcast.ejecutarOleada({ force, limit });
    res.json(r);
  } catch (e) {
    console.error("[Mundial] Error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Cron interno node-cron — DESACTIVADO 2026-09-15
// El Mundial ya terminó. El cron seguía enganchando contactos nuevos con tag
// cotorreo_crm cada tarde a las 6 PM y les mandaba la invitación a la quiniela.
// El endpoint HTTP /cron/mundial-oleada queda por si se necesita disparar manual.
/*
try {
  const cron = require("node-cron");
  cron.schedule("0 18 * * *", async () => {
    console.log("[Mundial] CRON disparado 6pm CR");
    try {
      const r = await mundialBroadcast.ejecutarOleada({});
      console.log("[Mundial] CRON resultado:", JSON.stringify(r));
    } catch (e) {
      console.error("[Mundial] CRON error:", e);
    }
  }, { timezone: "America/Costa_Rica" });
  console.log("[Mundial] CRON registrado: 6:00 PM CR diario");
} catch (e) {
  console.log("[Mundial] node-cron no disponible:", e.message);
}
*/
console.log("[Mundial] CRON diario DESACTIVADO (Mundial terminado)");

// ================================
// ALPADEL — CRON ONE-SHOT: sabado 6 jun 2026 a las 12:00 PM CR
// ================================
const alpadelBroadcast = require("./services/alpadelBroadcast");
app.post("/cron/alpadel-broadcast", async (req, res) => {
  const token = req.query.token || req.headers["x-cron-token"];
  const expected = process.env.MUNDIAL_CRON_TOKEN || "MAR2103-mundial-cron";
  if (token !== expected) return res.status(401).json({ error: "token invalido" });
  const force = req.query.force === "true";
  try {
    const r = await alpadelBroadcast.ejecutarAlpadel({ force });
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

try {
  const cron = require("node-cron");
  // "0 12 6 6 *" = 12:00 PM del 6 de junio (mes 6, dia 6)
  cron.schedule("0 12 6 6 *", async () => {
    console.log("[Alpadel] CRON disparado sabado 12pm CR");
    try {
      const r = await alpadelBroadcast.ejecutarAlpadel({});
      console.log("[Alpadel] CRON resultado:", JSON.stringify(r));
    } catch (e) {
      console.error("[Alpadel] CRON error:", e);
    }
  }, { timezone: "America/Costa_Rica" });
  console.log("[Alpadel] CRON registrado: sabado 6 jun 12:00 PM CR (one-shot)");
} catch (e) {
  console.log("[Alpadel] node-cron no disponible:", e.message);
}

// ================================
// VIGILANTE DE ESPERA — CRON cada 5 min + endpoint manual
// ================================
// El vigilante no le consulta nada a WATI, así que correrlo seguido no cuesta
// llamadas de API. Cada corrida solo lee Redis; gasta únicamente cuando hay una
// alerta de verdad que mandar.
// Token propio, sin default insegura. Si no está configurado el endpoint queda
// deshabilitado — el cron interno sigue corriendo igual. Antes reutilizaba el
// token del Mundial, que además está hardcodeado en el repo.
app.post("/cron/vigilante", async (req, res) => {
  const expected = process.env.VIGILANTE_CRON_TOKEN;
  if (!expected) return res.status(503).json({ error: "endpoint deshabilitado" });
  const token = req.query.token || req.headers["x-cron-token"];
  if (token !== expected) return res.status(401).json({ error: "token invalido" });
  try {
    res.json(await enviarAlertasEspera());
  } catch (e) {
    // Sin filtrar el mensaje de error al cliente.
    console.error("[Vigilante] endpoint error:", e?.message);
    res.status(500).json({ error: "fallo interno" });
  }
});

const VIGILANTE_CADA_MS = 5 * 60 * 1000;

// Candado de una sola corrida. Las alertas duplicadas ya las impide el SET NX
// de la clave de avisado, así que esto no es por duplicados: es para que no se
// apilen corridas si WATI se queda colgado. Cada alerta ahora espera 1,5 s
// entre envíos, así que una corrida con el tope de 10 puede tardar ~30 s.
let vigilanteCorriendo = false;

async function tickVigilante(origen) {
  if (vigilanteCorriendo) {
    console.log(`[Vigilante] ${origen} — ya hay una corrida en curso, se salta`);
    return;
  }
  vigilanteCorriendo = true;
  try {
    const r = await enviarAlertasEspera();
    if (r.enviadas || r.fallidas) {
      console.log(`[Vigilante] ${origen} —`, JSON.stringify(r));
    }
  } catch (e) {
    console.error(`[Vigilante] ${origen} error:`, e?.message);
  } finally {
    vigilanteCorriendo = false;
  }
}

// node-cron primero; si no está disponible, setInterval.
// El fallback NO es decorativo: node-cron está en package.json pero no estaba
// instalado en el entorno local, y si faltara en Render el vigilante no correría
// nunca — justo el modo de falla silencioso que este módulo existe para evitar.
let vigilanteProgramado = false;
try {
  const cron = require("node-cron");
  cron.schedule("*/5 * * * *", () => tickVigilante("cron"), {
    timezone: "America/Costa_Rica",
  });
  vigilanteProgramado = true;
  console.log("[Vigilante] programado con node-cron: cada 5 min");
} catch (e) {
  console.log("[Vigilante] node-cron no disponible:", e.message);
}

if (!vigilanteProgramado) {
  setInterval(() => tickVigilante("interval"), VIGILANTE_CADA_MS).unref?.();
  console.log("[Vigilante] programado con setInterval: cada 5 min");
}

// ================================
// SERVIDOR
// ================================
loadHandoffState().catch(e => console.log("Error inicial handoff:", e.message));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Servidor WhatsApp activo en puerto " + PORT);
  if (!process.env.WATI_TOKEN) {
    console.log("⚠️ Falta WATI_TOKEN (Render Env Vars). El bot NO podrá responder.");
  }
});
