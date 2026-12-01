import { describe, expect, it } from "vitest";

import { describe as describirAccion, reduce } from "./actions";
import {
  bill,
  billPresupuestoARS,
  billsDelMes,
  conMontoDelMes,
  cuotaRecurrente,
  cuotasRestantes,
  sugerirPrimerMes,
  tieneMontoDelMes,
} from "./bills";
import { mondaysInMonth, monthOfWeek, weekRangeLabel } from "./dates";
import { emptyData, normalizeData } from "./defaults";
import { computeEngine, necesidadReservaGastos, planMes } from "./engine";
import { ahorradoEnMes, ahorradoEsteMes, computeMetrics, projectGoal } from "./metrics";
import type { Compra, Corte, Data, GastoEspecial, Ingreso, PagoTarjeta, PaseAlAhorro, Recurrente, Tarjeta } from "./types";

/* ------------------------------- helpers ------------------------------- */

const $ = (pesos: number) => pesos * 100;
let seq = 0;
/** Timestamps crecientes: dentro de una misma fecha, lo creado después queda después. */
const ts = (fecha: string) => {
  const n = seq++;
  return `${fecha}T12:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`;
};

function base(settings: Partial<Data["settings"]> = {}): Data {
  const d = emptyData(new Date("2026-10-01T12:00:00"));
  d.settings = { ...d.settings, sueldo: $(2_000_000), ahorroPorcentaje: 20, tipoCambio: 1500, ...settings };
  return d;
}

const corte = (fecha: string, mp: number, extra: Partial<Corte> = {}): Corte => ({
  id: `c-${fecha}`,
  fecha,
  mp: $(mp),
  ahorro: 0,
  efectivo: 0,
  usd: 0,
  tipoCambio: 1500,
  creadoEn: ts(fecha),
  ...extra,
});

const sueldo = (fecha: string, pesos: number): Ingreso => ({
  id: `s-${fecha}`,
  fecha,
  monto: $(pesos),
  tipo: "sueldo",
  creadoEn: ts(fecha),
});

const visa: Tarjeta = { id: "visa", nombre: "Visa", color: "#f00", cierreDia: 10, vencimientoDia: 20, creadoEn: "x" };

const compra = (p: Partial<Compra> & Pick<Compra, "primerMes" | "montoCuota">): Compra => ({
  id: `k-${seq++}`,
  tarjetaId: "visa",
  descripcion: "compra",
  moneda: "ARS",
  cuotas: 1,
  especial: false,
  creadoEn: "x",
  ...p,
});

const pago = (fecha: string, mes: string, pesos: number): PagoTarjeta => ({
  id: `p-${fecha}`,
  tarjetaId: "visa",
  mes,
  fecha,
  montoARS: $(pesos),
  montoUSD: 0,
  tipoCambio: 1500,
  creadoEn: ts(fecha),
});

const pase = (fecha: string, pesos: number): PaseAlAhorro => ({
  id: `a-${fecha}-${pesos}`,
  fecha,
  monto: $(pesos),
  creadoEn: ts(fecha),
});

const especial = (fecha: string, pesos: number): GastoEspecial => ({
  id: `e-${fecha}`,
  fecha,
  monto: $(pesos),
  descripcion: "regalo",
  creadoEn: ts(fecha),
});

/** Noviembre 2026 tiene 4 semanas (lunes 2, 9, 16, 23). Sueldo 2M, ahorro 20% → libre 1,6M → base 400K/semana. */
function noviembre(mps: [string, number][], extra: (d: Data) => void = () => {}): Data {
  const d = base();
  d.ingresos.push(sueldo("2026-11-01", 2_000_000));
  for (const [f, mp] of mps) d.cortes.push(corte(f, mp));
  extra(d);
  return d;
}

/* -------------------------------- fechas -------------------------------- */

describe("fechas", () => {
  it("cada semana es del mes donde cae la mayoría de sus días", () => {
    // La del 28/9 al 4/10 es de octubre; la del 30/11 al 6/12, de diciembre.
    expect(mondaysInMonth("2026-10")).toEqual(["2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26"]);
    expect(mondaysInMonth("2026-11")).toEqual(["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23"]);
    expect(mondaysInMonth("2026-12")).toEqual(["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
    expect(monthOfWeek("2026-11-30")).toBe("2026-12");
    expect(monthOfWeek("2026-11-23")).toBe("2026-11");
  });
  it("arma rangos de semana legibles", () => {
    expect(weekRangeLabel("2026-10-12")).toBe("12 al 18 oct");
    expect(weekRangeLabel("2026-09-28")).toBe("28 sep al 4 oct");
  });
});

/* --------------------------------- plan --------------------------------- */

describe("plan del mes", () => {
  it("separa el ahorro primero y reparte el resto en los lunes del mes", () => {
    const p = planMes(noviembre([]), "2026-11");
    expect(p.ahorroDelSueldo).toBe($(400_000));
    expect(p.libre).toBe($(1_600_000));
    expect(p.base).toBe($(400_000));
    expect(p.sueldoEstimado).toBe(false);
  });

  it("usa el sueldo estimado si el del mes no está cargado", () => {
    const p = planMes(base({ sueldo: $(1_000_000) }), "2026-12");
    expect(p.sueldoEstimado).toBe(true);
    expect(p.libre).toBe($(800_000));
    expect(p.base).toBe($(160_000)); // diciembre tiene 5 semanas (30/11 al 28/12)
  });

  it("resta los resúmenes de tarjeta del mes antes de presupuestar", () => {
    const d = noviembre([], (d) => {
      d.tarjetas.push(visa);
      d.compras.push(compra({ primerMes: "2026-11", montoCuota: $(300_000) }));
    });
    const p = planMes(d, "2026-11");
    expect(p.tarjetas).toBe($(300_000));
    expect(p.base).toBe($(325_000));
  });

  it("si tarjetas + ahorro superan el sueldo, la base queda en 0 y registra el faltante", () => {
    const d = noviembre([], (d) => {
      d.tarjetas.push(visa);
      d.compras.push(compra({ primerMes: "2026-11", montoCuota: $(1_800_000) }));
    });
    const p = planMes(d, "2026-11");
    expect(p.base).toBe(0);
    expect(p.faltante).toBe($(200_000));
  });

  it("aguinaldo: como sueldo, mitad o todo al ahorro", () => {
    const conAguinaldo = (destino: Data["settings"]["aguinaldo"]) => {
      const d = noviembre([]);
      d.settings.aguinaldo = destino;
      d.ingresos.push({ id: "ag", fecha: "2026-11-01", monto: $(1_000_000), tipo: "aguinaldo", creadoEn: "x" });
      return planMes(d, "2026-11");
    };
    const pres = conAguinaldo("presupuesto");
    expect(pres.ahorroDelSueldo).toBe($(600_000)); // 20% de 3M
    expect(pres.libre).toBe($(2_400_000));
    const mitad = conAguinaldo("mitad");
    expect(mitad.aguinaldoAhorro).toBe($(500_000));
    expect(mitad.libre).toBe($(2_000_000)); // 2,5M − 20%
    const todo = conAguinaldo("ahorro");
    expect(todo.libre).toBe($(1_600_000));
    expect(todo.ahorroMeta).toBe($(1_400_000));
  });

  it("el sueldo cobrado a fin de mes cuenta para el mes al que corresponde", () => {
    const d = base();
    d.ingresos.push({ ...sueldo("2026-05-29", 1_000_000), mes: "2026-06" });
    expect(planMes(d, "2026-05").sueldoEstimado).toBe(true);
    const jun = planMes(d, "2026-06");
    expect(jun.sueldoEstimado).toBe(false);
    expect(jun.sueldo).toBe($(1_000_000));
  });

  it("modo monto fijo", () => {
    const d = noviembre([]);
    d.settings.ahorroModo = "monto";
    d.settings.ahorroMonto = $(500_000);
    expect(planMes(d, "2026-11").base).toBe($(375_000));
  });
});

/* ------------------------------- semanas ------------------------------- */

describe("gasto semanal y arrastre", () => {
  it("mide el gasto con el corte y suma TODO el sobrante a la semana siguiente", () => {
    const e = computeEngine(
      noviembre([
        ["2026-11-02", 1_600_000],
        ["2026-11-09", 1_250_000], // gastó 350K de 400K → sobran 50K
        ["2026-11-16", 800_000], // gastó 450K de 450K
      ]),
      "2026-11-17",
    );
    const [s1, s2, s3] = e.semanas;
    expect(s1.gastado).toBe($(350_000));
    expect(s1.diferencia).toBe($(50_000));
    expect(s2.limite).toBe($(450_000));
    expect(s2.gastado).toBe($(450_000));
    expect(s3.estado).toBe("actual");
    expect(s3.limite).toBe($(400_000));
    expect(e.actual?.lunes).toBe("2026-11-16");
  });

  it("el sobrante se sigue acumulando semana a semana", () => {
    const e = computeEngine(
      noviembre([
        ["2026-11-02", 1_600_000],
        ["2026-11-09", 1_300_000], // 300K → +100K
        ["2026-11-16", 1_000_000], // 300K de 500K → +200K
      ]),
      "2026-11-16",
    );
    expect(e.actual?.limite).toBe($(600_000));
    expect(e.actual?.acumulado).toBe($(200_000));
  });

  it("pagar la tarjeta NO es gasto: no hay pico en la semana del pago", () => {
    const d = noviembre(
      [
        ["2026-11-02", 1_600_000],
        ["2026-11-09", 1_300_000],
        ["2026-11-16", 750_000], // bajó 550K, pero 300K fueron el pago de la Visa
      ],
      (d) => {
        d.tarjetas.push(visa);
        d.compras.push(compra({ primerMes: "2026-11", montoCuota: $(300_000) }));
        d.pagos.push(pago("2026-11-12", "2026-11", 300_000));
      },
    );
    const e = computeEngine(d, "2026-11-16");
    expect(e.semanas[1].gastado).toBe($(250_000));
    expect(e.semanas[1].presupuesto).toBe($(325_000));
  });

  it("si te pasás, el déficit se reparte entre las semanas que quedan del mes", () => {
    const e = computeEngine(
      noviembre([
        ["2026-11-02", 1_600_000],
        ["2026-11-09", 900_000], // gastó 700K (300K de más)
        ["2026-11-16", 600_000], // gastó 300K = su límite
        ["2026-11-23", 300_000], // gastó 300K = su límite
      ]),
      "2026-11-23",
    );
    const [, s2, s3, s4] = e.semanas;
    expect(s2.limite).toBe($(300_000)); // 400K − 300K/3
    expect(s3.limite).toBe($(300_000)); // 400K − 200K/2
    expect(s4.limite).toBe($(300_000)); // 400K − 100K/1
    expect(s4.estado).toBe("actual");
  });

  it("un déficit sin recuperar se absorbe al cambiar de mes: diciembre arranca limpio", () => {
    const d = noviembre([
      ["2026-11-02", 1_600_000],
      ["2026-11-09", 900_000], // −300K
      ["2026-11-16", 600_000],
      ["2026-11-23", 300_000],
    ]);
    // Semana 23/11–29/11: límite 300K, gastó 400K. Cobra diciembre el lunes 30, antes del corte.
    d.ingresos.push({ ...sueldo("2026-11-30", 2_000_000), mes: "2026-12", creadoEn: "2026-11-30T08:00:00.000Z" });
    d.cortes.push({ ...corte("2026-11-30", 1_900_000), creadoEn: "2026-11-30T09:00:00.000Z" });
    const e = computeEngine(d, "2026-11-30");
    expect(e.semanas.find((s) => s.lunes === "2026-11-23")?.gastado).toBe($(400_000));
    expect(e.deficitAbsorbido["2026-11"]).toBe($(100_000));
    expect(e.actual?.lunes).toBe("2026-11-30");
    expect(e.actual?.arrastre).toBe(0);
    expect(e.actual?.limite).toBe($(320_000)); // 1,6M / 5 semanas de diciembre
  });

  it("un sobrante sí cruza de mes", () => {
    const d = noviembre([
      ["2026-11-02", 1_600_000],
      ["2026-11-09", 1_200_000],
      ["2026-11-16", 800_000],
      ["2026-11-23", 400_000],
      ["2026-11-30", 100_000], // última de noviembre: 300K de 400K → +100K
    ]);
    const e = computeEngine(d, "2026-11-30");
    expect(e.actual?.lunes).toBe("2026-11-30");
    expect(e.actual?.limite).toBe($(420_000)); // 320K base dic + 100K
  });

  it("si salteás un lunes, el gasto se reparte parejo entre las dos semanas", () => {
    const e = computeEngine(
      noviembre([
        ["2026-11-02", 1_600_000],
        ["2026-11-16", 900_000], // 700K en 14 días
      ]),
      "2026-11-16",
    );
    expect(e.semanas[0].gastado).toBeCloseTo($(350_000), 6);
    expect(e.semanas[1].gastado).toBeCloseTo($(350_000), 6);
  });

  it("semana pasada sin corte queda pendiente y su presupuesto sigue disponible", () => {
    const e = computeEngine(
      noviembre([
        ["2026-11-02", 1_600_000],
        ["2026-11-09", 1_200_000],
      ]),
      "2026-11-18",
    );
    expect(e.pendientes).toBe(1);
    expect(e.actual?.lunes).toBe("2026-11-16");
    expect(e.actual?.limite).toBe($(800_000)); // 400K esta semana + 400K de la pendiente
  });

  it("el primer corte a mitad de semana prorratea el presupuesto", () => {
    const e = computeEngine(noviembre([["2026-11-10", 1_600_000]]), "2026-11-10");
    expect(e.actual?.cobertura).toBeCloseTo(6 / 7, 10);
    expect(e.actual?.limite).toBeCloseTo($(400_000) * (6 / 7), 6);
  });

  it("los gastos especiales no cuentan para la semana pero sí bajan el ahorro del mes", () => {
    const d = noviembre(
      [
        ["2026-11-02", 1_600_000],
        ["2026-11-09", 800_000], // bajó 800K: 500K fueron un regalo especial
      ],
      (d) => d.especiales.push(especial("2026-11-07", 500_000)),
    );
    const e = computeEngine(d, "2026-11-09");
    expect(e.semanas[0].gastado).toBe($(300_000));
    expect(e.resumenes[0].especiales).toBe($(500_000));
  });

  it("los dólares se valúan al mismo tipo de cambio en las dos puntas", () => {
    const d = noviembre([], (d) => {
      d.settings.usaDolares = true;
      d.cortes.push(corte("2026-11-02", 1_000_000, { usd: 100_00, tipoCambio: 1500 }));
      d.cortes.push(corte("2026-11-09", 1_000_000, { usd: 100_00, tipoCambio: 1600 }));
    });
    expect(computeEngine(d, "2026-11-09").semanas[0].gastado).toBe(0);
  });

  it("ingreso extra a la semana suma al límite; mandar sobrante al ahorro lo resta", () => {
    const d = noviembre([["2026-11-02", 1_600_000]], (d) => {
      d.ingresos.push({ id: "x", fecha: "2026-11-04", monto: $(50_000), tipo: "extra", destino: "semana", creadoEn: "x" });
    });
    expect(computeEngine(d, "2026-11-05").actual?.limite).toBe($(450_000));
    d.sobrantes.push({ id: "s", fecha: "2026-11-05", monto: $(30_000), creadoEn: "x" });
    expect(computeEngine(d, "2026-11-05").actual?.limite).toBe($(420_000));
  });

  it("los movimientos cargados en el mismo flujo del corte quedan antes del corte", () => {
    // Primer corte el martes, después de pagar la tarjeta ese mismo día: no debe contarse en ningún intervalo.
    const d = noviembre([], (d) => {
      d.tarjetas.push(visa);
      d.compras.push(compra({ primerMes: "2026-11", montoCuota: $(300_000) }));
      d.pagos.push({ ...pago("2026-11-10", "2026-11", 300_000), creadoEn: "2026-11-10T10:00:00.000Z" });
      d.cortes.push({ ...corte("2026-11-10", 1_000_000), creadoEn: "2026-11-10T10:00:01.000Z" });
      d.cortes.push(corte("2026-11-16", 800_000));
    });
    const e = computeEngine(d, "2026-11-16");
    expect(e.intervalos[0].pagos).toBe(0);
    expect(e.intervalos[0].gasto).toBe($(200_000));
  });
});

/* ------------------------------- consultas ------------------------------- */

describe("consultas", () => {
  it("necesidad de la reserva de gastos para cubrir el mes", () => {
    const d = noviembre([["2026-11-09", 1_000_000]], (d) => {
      d.tarjetas.push(visa);
      d.compras.push(compra({ primerMes: "2026-11", montoCuota: $(200_000) }));
    });
    const e = computeEngine(d, "2026-11-09");
    // base = (1,6M − 200K)/4 = 350K; quedan esta semana + 2 lunes (16, 23) + tarjeta pendiente 200K
    const r = necesidadReservaGastos(d, e)!;
    expect(r.necesario).toBe($(350_000 * 3 + 200_000));
    expect(r.diferencia).toBe($(1_000_000 - 1_250_000));
  });
});

/* -------------------------- reservas y "Ahorrar" -------------------------- */

describe("ahorrado este mes", () => {
  it("compara la reserva de ahorro de hoy con la del último corte antes del mes", () => {
    const d = noviembre([], (d) => {
      d.cortes.push(corte("2026-10-26", 500_000, { ahorro: $(100_000) }));
      d.cortes.push(corte("2026-11-09", 900_000, { ahorro: $(400_000), usd: 10_000 })); // US$100
      d.pases.push(pase("2026-11-10", 50_000));
    });
    // 400K + 50K del pase + US$100 a 1500 − 100K
    expect(ahorradoEsteMes(d, computeEngine(d, "2026-11-11"), "2026-11")).toBe($(500_000));
  });

  it("si empezaste a mitad de mes, cuenta desde tu primer corte", () => {
    const d = noviembre([], (d) => {
      d.cortes.push(corte("2026-11-10", 1_000_000));
      d.cortes.push(corte("2026-11-12", 700_000, { ahorro: $(380_000) }));
    });
    expect(ahorradoEsteMes(d, computeEngine(d, "2026-11-15"), "2026-11")).toBe($(380_000));
    d.settings.usaReservaAhorro = false;
    expect(ahorradoEsteMes(d, computeEngine(d, "2026-11-15"), "2026-11")).toBeNull();
  });

  it("en un mes ya cerrado cuenta hasta su último corte (más lo pasado después, dentro del mes)", () => {
    const d = noviembre([], (d) => {
      d.cortes.push(corte("2026-10-13", 1_000_000));
      d.cortes.push(corte("2026-10-26", 600_000, { ahorro: $(380_000) }));
      d.pases.push(pase("2026-10-28", 20_000));
      d.cortes.push(corte("2026-11-02", 2_000_000, { ahorro: $(400_000) }));
      d.pases.push(pase("2026-11-03", 425_000));
    });
    const e = computeEngine(d, "2026-11-03");
    // Octubre: 380K + 20K del 28/10; el pase de noviembre no cuenta.
    expect(ahorradoEnMes(d, e, "2026-10")).toBe($(400_000));
    // Noviembre (en curso): 400K + 425K − 400K del corte de octubre.
    expect(ahorradoEnMes(d, e, "2026-11")).toBe($(425_000));
  });
});

describe("reservas y pases al ahorro", () => {
  it("ahorrar no es gasto ni toca el límite: solo mueve los saldos hasta el próximo corte", () => {
    // Necesita 1,6M (4 semanas de 400K) y tiene 2M: sobran 400K.
    const d = noviembre([], (d) => d.cortes.push(corte("2026-11-02", 2_000_000, { ahorro: $(400_000) })));
    const antes = computeEngine(d, "2026-11-04");
    d.pases.push(pase("2026-11-04", 300_000));
    const e = computeEngine(d, "2026-11-04");
    expect(e.actual?.limite).toBe(antes.actual?.limite);
    expect(e.reservas).toEqual({ gastos: $(1_700_000), ahorro: $(700_000), pasado: $(300_000), especiales: 0, fecha: "2026-11-04" });

    // El lunes el corte trae los saldos reales: gastó 100K (el pase no cuenta) y el corte vuelve a mandar.
    d.cortes.push(corte("2026-11-09", 1_600_000, { ahorro: $(700_000) }));
    const e2 = computeEngine(d, "2026-11-09");
    expect(e2.intervalos.at(-1)?.gasto).toBe($(100_000));
    expect(e2.reservas).toEqual({ gastos: $(1_600_000), ahorro: $(700_000), pasado: 0, especiales: 0, fecha: "2026-11-09" });
  });

  it("si en gastos no alcanza para lo que queda del mes, el límite baja: lo que falta se reparte entre las semanas", () => {
    // Necesita 1,6M (4 semanas de 400K) y tiene 1,3M: faltan 300K → 75K menos por semana.
    const d = noviembre([["2026-11-02", 1_300_000]]);
    const e = computeEngine(d, "2026-11-04");
    expect(e.actual?.ajuste).toBe($(75_000));
    expect(e.actual?.limite).toBe($(325_000));
    // "Te faltan" sigue diciendo cuánto falta (para sacarlo del ahorro, si preferís).
    expect(necesidadReservaGastos(d, e)!.paraSacar).toBe($(300_000));

    // Gastó justo los 325K: la semana que viene faltan los mismos 300K, entre 3 semanas.
    d.cortes.push(corte("2026-11-09", 975_000));
    const e2 = computeEngine(d, "2026-11-09");
    expect(e2.actual?.arrastre).toBe($(75_000)); // contra el límite sin ajuste le sobraron 75K…
    expect(e2.actual?.ajuste).toBe($(100_000)); // …pero siguen faltando 300K
    expect(e2.actual?.limite).toBe($(375_000)); // = 975K / 3 semanas que quedan, con la plata justa
    // Pasar al ahorro más de lo que sobra también baja el límite.
    d.pases.push(pase("2026-11-09", 30_000));
    expect(computeEngine(d, "2026-11-09").actual?.limite).toBe($(365_000));
  });

  it("antes de cobrar el sueldo del mes (o si lo cargaste después del corte) no se ajusta el límite", () => {
    const d = base();
    d.cortes.push(corte("2026-11-02", 0));
    expect(computeEngine(d, "2026-11-04").actual?.ajuste).toBe(0);
    d.ingresos.push(sueldo("2026-11-03", 2_000_000));
    expect(computeEngine(d, "2026-11-04").actual?.ajuste).toBe(0);
    // Ya con el sueldo en el corte: gastó 100K, pero dejó 500K en ahorro y en gastos quedan 1,4M para 1,5M.
    d.cortes.push(corte("2026-11-04", 1_400_000, { ahorro: $(500_000) }));
    expect(computeEngine(d, "2026-11-04").actual?.ajuste).toBe($(25_000));
  });

  it("si venís recuperando, el recupero de las semanas que faltan no cuenta como plata que falta", () => {
    const d = noviembre([
      ["2026-11-02", 1_600_000],
      ["2026-11-09", 1_000_000], // gastó 600K de 400K: 200K de recupero, 100K en cada una de las 2 que quedan después
    ]);
    const e = computeEngine(d, "2026-11-09");
    expect(e.actual?.arrastre).toBeCloseTo($(-200_000 / 3));
    expect(necesidadReservaGastos(d, e)!.diferencia).toBeCloseTo(0);
    expect(e.actual?.ajuste).toBe(0);
  });

  it("lo que pasás al ahorro baja lo que sobra en gastos", () => {
    const d = noviembre([["2026-11-09", 1_500_000]]);
    // base 400K: quedan esta semana + 2 lunes = 1,2M → sobran 300K
    expect(necesidadReservaGastos(d, computeEngine(d, "2026-11-10"))!.diferencia).toBe($(300_000));
    d.pases.push(pase("2026-11-10", 290_000));
    const r = necesidadReservaGastos(d, computeEngine(d, "2026-11-10"))!;
    expect(r.tenes).toBe($(1_210_000));
    expect(r.diferencia).toBe($(10_000));
    expect(r.paraAhorrar).toBe($(10_000));
  });

  it("sacar del ahorro sube gastos y baja ahorro, sin ser gasto: tapa lo que falta y el límite vuelve", () => {
    const d = noviembre([], (d) => {
      d.tarjetas.push(visa);
      d.compras.push(compra({ primerMes: "2026-11", montoCuota: $(200_000) }));
      d.cortes.push(corte("2026-11-09", 1_000_000, { ahorro: $(500_000) }));
    });
    // base 350K: necesita 3 semanas + la tarjeta = 1,25M → faltan 250K
    const antes = computeEngine(d, "2026-11-10");
    expect(necesidadReservaGastos(d, antes)!.diferencia).toBe($(-250_000));
    expect(necesidadReservaGastos(d, antes)!.paraSacar).toBe($(250_000));
    d.pases.push(pase("2026-11-10", -250_000));
    const e = computeEngine(d, "2026-11-10");
    expect(e.reservas).toEqual({ gastos: $(1_250_000), ahorro: $(250_000), pasado: $(-250_000), especiales: 0, fecha: "2026-11-10" });
    expect(antes.actual?.ajuste).toBeCloseTo($(250_000 / 3));
    expect(e.actual?.ajuste).toBe(0);
    expect(e.actual?.limite).toBe($(350_000));
    expect(necesidadReservaGastos(d, e)!.diferencia).toBe(0);

    // El lunes gastó justo el límite (350K): el pase no cuenta como gasto.
    d.cortes.push(corte("2026-11-16", 900_000, { ahorro: $(250_000) }));
    expect(computeEngine(d, "2026-11-16").intervalos.at(-1)?.gasto).toBe($(350_000));
  });

  it("con la reserva de gastos anotada aparte, se muestra sola y los cálculos usan el total", () => {
    const sinSeparar = noviembre([["2026-11-09", 1_500_000]]);
    const d = noviembre([], (d) => d.cortes.push(corte("2026-11-09", 1_500_000, { mpReserva: $(1_100_000) })));
    const [a, e] = [computeEngine(sinSeparar, "2026-11-10"), computeEngine(d, "2026-11-10")];
    expect(e.actual?.limite).toBe(a.actual?.limite);
    expect(necesidadReservaGastos(d, e)).toEqual(necesidadReservaGastos(sinSeparar, a));
    expect(a.reservas?.reservaGastos).toBeUndefined();
    expect(e.reservas?.gastos).toBe($(1_500_000));
    expect(e.reservas?.reservaGastos).toBe($(1_100_000));
    // "Ahorrar" y un especial después del corte salen de la reserva.
    d.pases.push(pase("2026-11-10", 200_000));
    d.especiales.push(especial("2026-11-10", 50_000));
    expect(computeEngine(d, "2026-11-10").reservas?.reservaGastos).toBe($(850_000));
    // Si pasás al ahorro más de lo que tenía la reserva, el resto salió de la cuenta: la reserva queda en 0, no negativa.
    d.pases.push(pase("2026-11-10", 1_000_000));
    expect(computeEngine(d, "2026-11-10").reservas?.reservaGastos).toBe(0);
  });

  it("un gasto especial cargado después del corte sale de la reserva de gastos y de lo que sobra", () => {
    const d = noviembre([["2026-11-09", 1_500_000]], (d) => d.especiales.push(especial("2026-11-07", 50_000)));
    const antes = computeEngine(d, "2026-11-11");
    expect(necesidadReservaGastos(d, antes)!.diferencia).toBe($(300_000)); // el especial de antes del corte ya está en el saldo
    d.especiales.push(especial("2026-11-11", 300_000));
    const e = computeEngine(d, "2026-11-11");
    expect(e.reservas).toEqual({ gastos: $(1_200_000), ahorro: 0, pasado: 0, especiales: $(300_000), fecha: "2026-11-11" });
    expect(e.actual?.limite).toBe(antes.actual?.limite);
    expect(necesidadReservaGastos(d, e)!.diferencia).toBe(0);
  });

  it("mandar el sobrante al ahorro también mueve los saldos, y lo que sobra en gastos no cambia", () => {
    const d = noviembre([
      ["2026-11-02", 1_600_000],
      ["2026-11-09", 1_300_000], // gastó 300K de 400K: 100K de sobrante para esta semana
    ]);
    const antes = necesidadReservaGastos(d, computeEngine(d, "2026-11-10"))!;
    d.sobrantes.push({ id: "s", fecha: "2026-11-10", monto: $(100_000), creadoEn: ts("2026-11-10") });
    const e = computeEngine(d, "2026-11-10");
    expect(e.reservas?.gastos).toBe($(1_200_000));
    expect(e.reservas?.ahorro).toBe($(100_000));
    expect(necesidadReservaGastos(d, e)!.diferencia).toBe(antes.diferencia);
  });

  it("pagar una tarjeta después del corte no cambia lo que sobra hasta el próximo corte", () => {
    const d = noviembre([["2026-11-09", 1_000_000]], (d) => {
      d.tarjetas.push(visa);
      d.compras.push(compra({ primerMes: "2026-11", montoCuota: $(200_000) }));
    });
    const antes = necesidadReservaGastos(d, computeEngine(d, "2026-11-11"))!;
    d.pagos.push(pago("2026-11-11", "2026-11", 200_000));
    const r = necesidadReservaGastos(d, computeEngine(d, "2026-11-11"))!;
    expect(r.necesario).toBe(antes.necesario);
    expect(r.diferencia).toBe($(1_000_000 - 1_250_000));
  });

  it("si en el corte ya está el sueldo del mes que viene, lo que sobra es el ahorro de ese mes", () => {
    // Noviembre tiene 4 semanas (2 al 23) → base 1,6M / 4 = 400K. Diciembre tiene 5 (30/11 al 28/12) → 320K.
    const d = base();
    d.ingresos.push(sueldo("2026-11-02", 2_000_000));
    d.ingresos.push({ ...sueldo("2026-11-23", 2_000_000), mes: "2026-12" }); // diciembre, adelantado y antes del corte
    d.cortes.push(corte("2026-11-23", 2_480_000));
    const r = necesidadReservaGastos(d, computeEngine(d, "2026-11-23"))!;
    // Necesita lo que queda de la semana (400K) + todo diciembre (2M − 20% de ahorro = 1,6M).
    expect(r.mesQueViene).toEqual({ mes: "2026-12", monto: $(1_600_000) });
    expect(r.necesario).toBe($(400_000 + 1_600_000));
    expect(r.diferencia).toBe($(480_000)); // 400K de ahorro de diciembre + 80K que quedó de noviembre
  });

  it("la semana del último lunes del mes que cae casi toda en el siguiente es del mes nuevo: no carga el déficit", () => {
    // Se pasó 300K en la última semana de noviembre; el lunes 30 cobra diciembre.
    const d = noviembre([
      ["2026-11-02", 1_600_000],
      ["2026-11-09", 1_200_000],
      ["2026-11-16", 800_000],
      ["2026-11-23", 400_000],
    ]);
    d.ingresos.push({ ...sueldo("2026-11-30", 2_000_000), mes: "2026-12", creadoEn: "2026-11-30T08:00:00.000Z" });
    d.cortes.push({ ...corte("2026-11-30", 1_700_000), creadoEn: "2026-11-30T09:00:00.000Z" }); // gastó 700K de 400K
    const e = computeEngine(d, "2026-12-01");
    expect(e.actual?.lunes).toBe("2026-11-30");
    expect(e.actual?.mes).toBe("2026-12");
    expect(e.deficitAbsorbido["2026-11"]).toBe($(300_000));
    expect(e.actual?.arrastre).toBe(0);
    expect(e.actual?.limite).toBe($(320_000)); // 1,6M / 5 semanas de diciembre
  });

  it("sin reserva de ahorro aparte no hay pases que aplicar", () => {
    const d = noviembre([["2026-11-02", 1_600_000]], (d) => (d.settings.usaReservaAhorro = false));
    d.pases.push(pase("2026-11-03", 100_000));
    expect(computeEngine(d, "2026-11-03").reservas).toEqual({ gastos: $(1_600_000), ahorro: 0, pasado: 0, especiales: 0, fecha: "2026-11-02" });
  });
});

/* ------------------------------- tarjetas ------------------------------- */

describe("fijos con monto por mes (ej: la cuota del Fiat)", () => {
  const fiat = (): Recurrente => ({
    id: "fiat",
    tarjetaId: "visa",
    descripcion: "Plan Fiat",
    moneda: "ARS",
    monto: $(400_000),
    montos: { "2026-10": $(400_000) },
    desdeMes: "2026-10",
    veces: {},
    creadoEn: "x",
  });

  it("usa el monto anotado del mes; si no hay, el último anotado antes; si no, el base", () => {
    const r = { ...fiat(), montos: { "2026-10": $(400_000), "2026-12": $(420_000) } };
    expect(cuotaRecurrente(r, "2026-10")).toBe($(400_000));
    expect(cuotaRecurrente(r, "2026-11")).toBe($(400_000));
    expect(cuotaRecurrente(r, "2026-12")).toBe($(420_000));
    expect(cuotaRecurrente(r, "2027-03")).toBe($(420_000));
    expect(cuotaRecurrente({ ...fiat(), montos: undefined }, "2026-11")).toBe($(400_000));
  });

  it("anotar el monto de un mes no cambia los meses anteriores y actualiza el estimado", () => {
    const r = conMontoDelMes(fiat(), "2026-11", $(412_000));
    expect(cuotaRecurrente(r, "2026-10")).toBe($(400_000));
    expect(cuotaRecurrente(r, "2026-11")).toBe($(412_000));
    expect(cuotaRecurrente(r, "2027-01")).toBe($(412_000));
    expect(r.monto).toBe($(412_000));
    expect(tieneMontoDelMes(r, "2026-11")).toBe(true);
    expect(tieneMontoDelMes(r, "2026-12")).toBe(false);
  });

  it("corregir un mes viejo no pisa el estimado de los que vienen", () => {
    const r = conMontoDelMes(conMontoDelMes(fiat(), "2026-11", $(412_000)), "2026-10", $(401_000));
    expect(cuotaRecurrente(r, "2026-10")).toBe($(401_000));
    expect(r.monto).toBe($(412_000));
  });

  it("borrar el monto de un mes vuelve al estimado", () => {
    const r = conMontoDelMes(conMontoDelMes(fiat(), "2026-11", $(412_000)), "2026-11", null);
    expect(cuotaRecurrente(r, "2026-11")).toBe($(400_000));
    expect(r.monto).toBe($(400_000));
  });

  it("el resumen usa el monto del mes, y con 2 cuotas juntas el presupuesto cuenta una (la de ese mes)", () => {
    const d = base();
    d.tarjetas.push(visa);
    d.recurrentes.push({ ...conMontoDelMes(fiat(), "2026-11", $(412_000)), veces: { "2026-11": 2 } });
    const nov = bill(d, "visa", "2026-11");
    expect(nov.ars).toBe($(824_000));
    expect(billPresupuestoARS(nov, 1500)).toBe($(412_000));
    expect(planMes(d, "2026-12").tarjetas).toBe($(412_000));
  });
});

describe("resúmenes de tarjeta", () => {
  const data = (): Data => {
    const d = base();
    d.tarjetas.push(visa);
    d.compras.push(compra({ id: "zap", descripcion: "Zapatillas", primerMes: "2026-10", montoCuota: $(30_000), cuotas: 3 }));
    d.compras.push(compra({ id: "reg", descripcion: "Regalo", primerMes: "2026-11", montoCuota: $(50_000), especial: true }));
    d.compras.push(compra({ id: "sub", descripcion: "Claude", primerMes: "2026-11", montoCuota: 20_00, moneda: "USD" }));
    const fiat: Recurrente = {
      id: "fiat",
      tarjetaId: "visa",
      descripcion: "Plan auto",
      moneda: "ARS",
      monto: $(400_000),
      desdeMes: "2026-10",
      veces: { "2026-12": 2, "2027-01": 0 },
      creadoEn: "x",
    };
    d.recurrentes.push(fiat);
    return d;
  };

  it("arma las líneas con número de cuota y recurrentes", () => {
    const b = bill(data(), "visa", "2026-11");
    expect(b.lines.map((l) => l.descripcion)).toEqual(["Plan auto", "Regalo", "Zapatillas", "Claude"]);
    expect(b.lines.find((l) => l.refId === "zap")?.cuota).toEqual({ n: 2, de: 3 });
    expect(b.ars).toBe($(480_000));
    expect(b.usd).toBe(20_00);
    expect(b.especialARS).toBe($(50_000));
  });

  it("las compras especiales no salen del presupuesto y el USD se convierte", () => {
    const b = bill(data(), "visa", "2026-11");
    expect(billPresupuestoARS(b, 1500)).toBe($(430_000 + 30_000)); // 480K − 50K especial + US$20×1500
  });

  it("dos cuotas del fijo en un resumen: la caja las muestra, el presupuesto cuenta una por mes", () => {
    const d = data();
    const dic = bill(d, "visa", "2026-12");
    expect(dic.ars).toBe($(830_000));
    expect(dic.lines.find((l) => l.refId === "fiat")?.veces).toBe(2);
    expect(billPresupuestoARS(dic, 1500)).toBe($(430_000));
    // Enero no vino ninguna: igual se presupuesta una.
    const [ene] = billsDelMes(d, "2027-01");
    expect(ene.lines).toHaveLength(0);
    expect(billPresupuestoARS(ene, 1500)).toBe($(400_000));
    expect(planMes(d, "2027-01").tarjetas).toBe($(400_000));
  });

  it("si está pagado, el presupuesto usa lo que realmente salió", () => {
    const d = data();
    d.pagos.push({ ...pago("2026-11-20", "2026-11", 520_000), montoUSD: 20_00 });
    const b = bill(d, "visa", "2026-11");
    expect(b.pagado).toBe(true);
    expect(billPresupuestoARS(b, 1500)).toBe($(520_000 + 30_000 - 50_000));
  });

  it("cuotas restantes", () => {
    const c = compra({ primerMes: "2026-10", montoCuota: 1, cuotas: 6 });
    expect(cuotasRestantes(c, "2026-09")).toBe(6);
    expect(cuotasRestantes(c, "2026-12")).toBe(4);
    expect(cuotasRestantes(c, "2027-05")).toBe(0);
  });

  it("solo lista tarjetas con movimiento en el mes", () => {
    const d = data();
    d.tarjetas.push({ ...visa, id: "mp", nombre: "MP" });
    expect(billsDelMes(d, "2026-11").map((b) => b.tarjetaId)).toEqual(["visa"]);
  });

  it("sugiere el mes de la primera cuota según cierre y vencimiento", () => {
    expect(sugerirPrimerMes({ cierreDia: 10, vencimientoDia: 20 }, "2026-10-05")).toBe("2026-10");
    expect(sugerirPrimerMes({ cierreDia: 10, vencimientoDia: 20 }, "2026-10-15")).toBe("2026-11");
    expect(sugerirPrimerMes({ cierreDia: 25, vencimientoDia: 5 }, "2026-10-20")).toBe("2026-11");
    expect(sugerirPrimerMes({ cierreDia: 25, vencimientoDia: 5 }, "2026-10-27")).toBe("2026-12");
    expect(sugerirPrimerMes(undefined, "2026-10-27")).toBe("2026-11");
  });
});

/* ------------------------------ resúmenes ------------------------------ */

describe("resumen mensual y métricas", () => {
  function dosMeses(): Data {
    const d = noviembre([
      ["2026-11-02", 1_600_000],
      ["2026-11-09", 1_250_000],
      ["2026-11-16", 900_000],
      ["2026-11-23", 550_000],
    ]);
    d.ingresos.push({ ...sueldo("2026-11-30", 2_000_000), mes: "2026-12" });
    d.cortes.push(corte("2026-11-30", 200_000 + 2_000_000)); // última de octubre: 350K
    d.cortes.push(corte("2026-12-07", 1_900_000));
    d.cortes.push(corte("2026-12-14", 1_600_000));
    d.cortes.push(corte("2026-12-21", 1_300_000));
    d.cortes.push(corte("2026-12-28", 1_000_000));
    d.cortes.push(corte("2027-01-04", 700_000));
    return d;
  }

  it("calcula consumo y ahorro real de los meses completos", () => {
    const e = computeEngine(dosMeses(), "2027-01-04");
    const [oct, nov] = e.resumenes;
    expect(oct.completo).toBe(true);
    expect(oct.parcial).toBe(false);
    expect(oct.consumo).toBe($(1_400_000));
    expect(oct.ahorroReal).toBe($(600_000));
    expect(nov.completo).toBe(true);
    expect(nov.consumo).toBe($(1_500_000));
  });

  it("promedios y variación contra el mes anterior", () => {
    const d = dosMeses();
    const e = computeEngine(d, "2027-01-04");
    const m = computeMetrics(d, e);
    expect(m.promedio4).toBe($(300_000));
    expect(m.promedioMensual).toBe($(1_450_000));
    expect(m.vsMesAnterior).toBeCloseTo(100_000 / 1_400_000, 10);
  });

  it("el primer mes arrancado a mitad de mes es parcial y no entra en promedios", () => {
    const e = computeEngine(noviembre([["2026-11-10", 1_600_000], ["2026-11-16", 1_300_000]]), "2026-11-16");
    expect(e.resumenes[0].parcial).toBe(true);
  });

  it("proyecta la meta en dólares: cuánto comprar por mes", () => {
    const d = dosMeses();
    d.settings.meta = { nombre: "Dólares", moneda: "USD", monto: 2000_00, fecha: "2027-03-31" };
    const e = computeEngine(d, "2027-01-04");
    const g = projectGoal(d, e, computeMetrics(d, e), "2026-12")!;
    expect(g.faltante).toBe(2000_00);
    expect(g.mesesHastaFecha).toBe(4);
    expect(g.requeridoMensual).toBe(500_00);
    expect(g.requeridoMensualARS).toBe($(750_000));
    expect(g.ritmoFuente).toBe("historial");
  });
});

/* -------------------------------- reducer -------------------------------- */

describe("reducer", () => {
  it("un corte por fecha y upsert idempotente", () => {
    let d = base();
    const c = corte("2026-10-05", 100);
    d = reduce(d, { type: "corte/save", corte: c });
    d = reduce(d, { type: "corte/save", corte: c });
    d = reduce(d, { type: "corte/save", corte: { ...c, id: "otro", mp: $(5) } });
    expect(d.cortes).toHaveLength(1);
    expect(d.cortes[0].id).toBe("otro");
  });

  it("pases al ahorro: upsert idempotente y se pueden deshacer", () => {
    let d = base();
    const p = pase("2026-10-07", 50_000);
    d = reduce(d, { type: "pase/save", pase: p });
    d = reduce(d, { type: "pase/save", pase: p });
    expect(d.pases).toHaveLength(1);
    d = reduce(d, { type: "pase/delete", id: p.id });
    expect(d.pases).toHaveLength(0);
    expect(describirAccion({ type: "pase/save", pase: p })).toBe("Ahorro: $50.000 de gastos a la reserva de ahorro");
    expect(describirAccion({ type: "pase/save", pase: { ...p, monto: -p.monto } })).toBe("Sacar del ahorro: $50.000 a la reserva de gastos");
  });

  it("datos de antes de los pases se completan, y se conservan campos que esta versión no conoce", () => {
    const d = normalizeData({ ...emptyData(), pases: undefined, algoNuevo: [1] });
    expect(d.pases).toEqual([]);
    expect((d as unknown as { algoNuevo: number[] }).algoNuevo).toEqual([1]);
  });

  it("borrar una tarjeta en uso la archiva", () => {
    let d = base();
    d = reduce(d, { type: "tarjeta/save", tarjeta: visa });
    d = reduce(d, { type: "compra/save", compra: compra({ primerMes: "2026-10", montoCuota: 1 }) });
    d = reduce(d, { type: "tarjeta/delete", id: "visa" });
    expect(d.tarjetas[0].archivada).toBe(true);
  });
});
