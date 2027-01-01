// Cierres y horarios por fecha. Correr con: node tests/test_horario_especial.js
const { crearHorario, horarioEspecial } = require("../services/horarioEspecial");

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log("✅", name); pass++; }
  catch (e) { console.log("❌", name, "—", e.message); fail++; }
}
function eq(a, b) { if (a !== b) throw new Error(`esperado ${JSON.stringify(b)}, recibido ${JSON.stringify(a)}`); }
function tiene(s, x) { if (!s.includes(x)) throw new Error(`falta ${JSON.stringify(x)} en ${JSON.stringify(s)}`); }
const cr = (s) => new Date(`${s}:00-06:00`);

const TODOS = ["Plaza Cotorreo", "Alpadel", "Cotorreo Taquería", "Bebros"];
const h = crearHorario([
  { fecha: "2026-12-31", cierra: "18:00", negocios: TODOS },
  { fecha: "2027-01-01", cerrado: true, negocios: TODOS, saludo: "¡Feliz año! 💚" }
]);

// El caso real: 31-dic-2026, 7:47 p.m., "Hoy están abiertos"
t("31-dic 7:47 p.m.: cerrado", () => eq(h.estadoPlaza(cr("2026-12-31T19:47")).isOpen, false));
t("31-dic 5:59 p.m.: abierto", () => eq(h.estadoPlaza(cr("2026-12-31T17:59")).isOpen, true));
t("31-dic: la pregunta real recibe las 6 pm", () =>
  tiene(h.respuestaPara("Hoy están abiertos", cr("2026-12-31T19:47")), "cerramos a las 6:00 pm"));
t("31-dic: '¿mañana abren?' contesta el 1-ene", () =>
  tiene(h.respuestaPara("¿Mañana abren?", cr("2026-12-31T12:00")), "El viernes 1 de enero estamos cerrados"));

for (const hora of ["00:10", "09:30", "13:00", "23:50"]) {
  t(`1-ene ${hora}: cerrado todo el día`, () => eq(h.estadoPlaza(cr(`2027-01-01T${hora}`)).isOpen, false));
}
t("1-ene: texto exacto", () => eq(h.respuestaPara("¿Están abiertos hoy?", cr("2027-01-01T13:00")),
  "⏰ *Hoy viernes 1 de enero estamos cerrados* en Plaza Cotorreo, Alpadel, Cotorreo Taquería y Bebros.\n" +
  "Volvemos el sábado 2 de enero en horario normal. ¡Feliz año! 💚"));
for (const frase of ["a que hora abren", "Cuál es el horario hoy?", "Pádel hoy ?", "hay mesa para hoy?", "ya cerraron o están abiertos"]) {
  t(`1-ene: contesta «${frase}»`, () => tiene(h.respuestaPara(frase, cr("2027-01-01T13:00")), "estamos cerrados"));
}
for (const frase of ["cuanto cuesta el guacamole", "gracias", "feliz año", "❤️"]) {
  t(`1-ene: no secuestra «${frase}»`, () => eq(h.respuestaPara(frase, cr("2027-01-01T13:00")), ""));
}

t("2-ene 1 p.m.: abierto y sin aviso", () => {
  eq(h.estadoPlaza(cr("2027-01-02T13:00")).isOpen, true);
  eq(h.avisoDeHoy(cr("2027-01-02T13:00")), "");
  eq(h.respuestaPara("están abiertos hoy?", cr("2027-01-02T13:00")), "");
});
t("1-ene a las 11:59 p.m. CR sigue siendo 1-ene (ya es 2-ene en UTC)", () =>
  eq(h.estadoPlaza(cr("2027-01-01T23:59")).cerradoTodoElDia, true));

// Horario normal, igual que antes
const n = crearHorario([]);
t("normal: jueves 9:59 p.m. abierto, 10 p.m. cerrado", () => {
  eq(n.estadoPlaza(cr("2027-01-07T21:59")).isOpen, true);
  eq(n.estadoPlaza(cr("2027-01-07T22:00")).isOpen, false);
});
t("normal: viernes 11:59 p.m. abierto; domingo 9 a.m. abierto", () => {
  eq(n.estadoPlaza(cr("2027-01-08T23:59")).isOpen, true);
  eq(n.estadoPlaza(cr("2027-01-10T09:00")).isOpen, true);
});
t("apertura: 9 a.m. dice hoy, 10:30 p.m. dice mañana", () => {
  eq(n.proximaApertura(cr("2027-01-07T09:00")), "hoy a las 11:00 am");
  eq(n.proximaApertura(cr("2027-01-07T22:30")), "mañana a las 11:00 am");
});
t("apertura se salta el día cerrado", () =>
  eq(h.proximaApertura(cr("2026-12-31T19:47")), "el sábado 2 de enero a las 11:00 am"));

t("entradas malas se ignoran y no tumban nada", () => {
  const avisos = [];
  const m = crearHorario([null, {}, { fecha: "2027-02-30", cerrado: true, negocios: TODOS },
    { fecha: "2027-03-25", negocios: TODOS }, { fecha: "2027-03-26", cerrado: true, cierra: "18:00", negocios: TODOS },
    { fecha: "2027-03-27", cierra: "25:00", negocios: TODOS }], (x) => avisos.push(x));
  eq(avisos.length, 6);
  eq(m.estadoPlaza(cr("2027-03-25T13:00")).isOpen, true);
});
t("el archivo real carga y trae el 1-ene-2027", () =>
  eq(horarioEspecial.estadoPlaza(cr("2027-01-01T13:00")).cerradoTodoElDia, true));

console.log(`\nResultado: ${pass} pass / ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
