// Corre las migraciones y el seed contra un Postgres de verdad (pglite, el mismo
// motor compilado a WASM) y verifica que las reglas del modelo se cumplan en la base
// y no solo en la UI, como pide CLAUDE.md §3.
//
// Vale doble en este proyecto: nadie del equipo tiene Postgres instalado, así que sin
// esto la única forma de saber si una migración corre sería aplicarla en Supabase y
// ver qué explota.

import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const AQUI = dirname(fileURLToPath(import.meta.url));
const leer = (ruta: string) => readFileSync(join(AQUI, ruta), "utf8");

let db: PGlite;

/** Ejecuta en una transacción y devuelve el error si lo hubo.
 *  Es importante commitear: la validación de que las líneas cuadran es una
 *  constraint trigger DIFERIDA, así que recién se evalúa al cerrar la transacción.
 *  Probarla con rollback la saltearía y daría un falso verde. */
async function intentar(sql: string): Promise<string | null> {
  try {
    await db.exec("begin");
    await db.exec(sql);
    await db.exec("commit");
    return null;
  } catch (e) {
    await db.exec("rollback").catch(() => {});
    return (e as Error).message;
  }
}

beforeAll(async () => {
  db = new PGlite();
  // Supabase trae el esquema `auth`; acá se emula lo mínimo que las migraciones
  // referencian (auth.users para las FK, auth.jwt/uid para las políticas de RLS).
  await db.exec(`
    create schema if not exists auth;
    create table auth.users (id uuid primary key default gen_random_uuid(), email text);
    create or replace function auth.jwt() returns jsonb as $$
      select coalesce(current_setting('request.jwt.claims', true), '{}')::jsonb;
    $$ language sql stable;
    create or replace function auth.uid() returns uuid as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$ language sql stable;
  `);
  await db.exec(leer("migrations/0001_esquema.sql"));
  await db.exec(leer("migrations/0002_rls.sql"));
  // El seed va antes que 0003 porque 0003 inserta catálogo y necesita las
  // grupos. Sobre una base recién sembrada sus inserts no encuentran nada
  // que agregar, lo que de paso verifica que se puede correr dos veces.
  await db.exec(leer("seed.sql"));
  await db.exec(leer("migrations/0003_migracion_quicken.sql"));
  await db.exec(leer("migrations/0004_tc_no_va_en_el_movimiento.sql"));
  await db.exec(leer("migrations/0005_proyeccion_sin_cuenta.sql"));
  await db.exec(leer("migrations/0006_vista_sin_clasificar_con_origen.sql"));
  await db.exec(leer("migrations/0007_guardar_movimiento.sql"));
  await db.exec(leer("migrations/0008_numero_de_documento.sql"));
  await db.exec(leer("migrations/0009_usuarios_autorizados.sql"));
  await db.exec(leer("migrations/0010_presupuesto_mensual.sql"));
  await db.exec(leer("migrations/0011_categorias_fuera_del_control.sql"));
  await db.exec(leer("migrations/0012_tres_niveles.sql"));
  await db.exec(leer("migrations/0013_hito.sql"));
  await db.exec(leer("migrations/0014_maestros.sql"));
  await db.exec(leer("migrations/0015_naturaleza_en_la_subcategoria.sql"));
  await db.exec(leer("migrations/0016_doc_tipo_por_linea.sql"));
  await db.exec(leer("migrations/0017_registro_de_control.sql"));
  await db.exec(leer("migrations/0018_presupuesto_linea_base.sql"));
  await db.exec(leer("migrations/0019_cargos.sql"));
  await db.exec(leer("migrations/0020_categoria_fuera_del_control.sql"));
  await db.exec(leer("migrations/0021_proyeccion_del_anio.sql"));
}, 60_000);

const contar = async (tabla: string): Promise<number> => {
  const r = await db.query<{ n: number }>(`select count(*)::int as n from ${tabla}`);
  return r.rows[0]!.n;
};

describe("migraciones y seed", () => {
  it("carga el catálogo real completo (§5)", async () => {
    expect(await contar("empresas")).toBe(5);
    // 9 de banco + 4 auxiliares (facturas por cobrar y proyectos aprobados, CLP y
    // USD cada una) + la de control con CLA Perú, que no entra a ninguna vista.
    expect(await contar("cuentas")).toBe(14);
    expect(await contar("grupos")).toBe(16);
    // 284 del catálogo original + 9 que aparecieron en los movimientos reales,
    // menos las 3 que 0012 devuelve a su lugar como subcategorías.
    expect(await contar("categorias")).toBe(290);
    // Las tres ramas que Quicken tenía en tres niveles (§5).
    expect(await contar("subcategorias")).toBe(3);
    expect(await contar("parametros")).toBe(3);
  });

  it("deja registrar un movimiento sin empresa (la bolsa de proyección)", async () => {
    expect(
      await intentar(
        `insert into movimientos (fecha, cuenta_id, monto, moneda, origen)
         values ('2026-09-14', 'a1', -365000, 'CLP', 'prueba-bolsa')`
      )
    ).toBeNull();
    // Se limpia: los tests commitean de verdad, y el de la carga cuenta por
    // `origen is not null`.
    await db.exec(`delete from movimientos where origen = 'prueba-bolsa'`);
  });

  it("el script de recuperación se basta solo, aunque falte la columna", async () => {
    // Se rompió de verdad, y justo en la última línea de 1.200: la columna no estaba
    // porque el script daba por hecho que 0013 ya se había aplicado. Se reproduce
    // sacando la columna: si el script solo se probara sobre el esquema completo,
    // este test pasaría sin comprobar nada.
    const sql = readFileSync(join(AQUI, "carga/3_recuperar_hito.sql"), "utf8");
    await db.exec(`alter table movimientos drop column hito`);

    await expect(db.exec(sql)).resolves.toBeDefined();

    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.columns
       where table_name = 'movimientos' and column_name = 'hito'`
    );
    expect(r.rows[0]!.n).toBe(1);

    // Y de nuevo, tal cual: se entrega para pegarlo más de una vez si algo quedó a
    // medias, así que no puede fallar por la columna que él mismo acaba de crear.
    await expect(db.exec(sql)).resolves.toBeDefined();
  });

  it("las migraciones se pueden correr dos veces", async () => {
    // Se pegan a mano en el editor de Supabase, y ahí una corrida puede quedar a
    // medias o repetirse. Ya pasó dos veces: primero con el hito y después con 0015,
    // que reventó con "la columna naturaleza ya existe" después de haber aplicado
    // media migración. Correrlas de nuevo tiene que ser inofensivo.
    for (const archivo of [
      "migrations/0014_maestros.sql",
      "migrations/0015_naturaleza_en_la_subcategoria.sql",
      "migrations/0016_doc_tipo_por_linea.sql",
      "migrations/0017_registro_de_control.sql",
      "migrations/0018_presupuesto_linea_base.sql",
      "migrations/0019_cargos.sql",
      "migrations/0020_categoria_fuera_del_control.sql",
      "migrations/0021_proyeccion_del_anio.sql",
    ]) {
      await expect(db.exec(leer(archivo))).resolves.toBeDefined();
    }

    // Y el estado tiene que quedar igual, no a medias: el check de la columna sigue
    // puesto aunque `add column if not exists` no lo hubiera vuelto a agregar.
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_constraint
       where conrelid = 'subcategorias'::regclass
         and conname = 'subcategorias_naturaleza_check'`
    );
    expect(r.rows[0]!.n).toBe(1);
    expect(
      await intentar(
        `insert into subcategorias (id, categoria_id, nombre, naturaleza)
         values ('x', 'arriendo-oficina', 'X', 'inventada')`
      )
    ).toMatch(/subcategorias_naturaleza_check/);
  });

  it("guarda un proveedor con sus datos bancarios", async () => {
    expect(
      await intentar(
        `insert into proveedores (id, nombre, rut, cod_banco, cuenta, correo)
         values ('smartbricks', 'Smartbricks Technologies SPA', '766244890', '37',
                 '70684756', 'karina.urbina@smartbricks.cl')`
      )
    ).toBeNull();
    const r = await db.query<{ activo: boolean }>(
      `select activo from proveedores where id = 'smartbricks'`
    );
    // Nace activo: darlo de alta ES la decisión de "a este se le transfiere".
    expect(r.rows[0]!.activo).toBe(true);
    await db.exec(`delete from proveedores where id = 'smartbricks'`);
  });

  it("la cuenta guarda su número para la columna Cta_origen", async () => {
    await db.exec(`update cuentas set numero = '73021634' where id = 'a1'`);
    const r = await db.query<{ numero: string | null }>(
      `select numero from cuentas where id = 'a1'`
    );
    expect(r.rows[0]!.numero).toBe("73021634");
    // Las auxiliares no tienen: son registros de Quicken, no cuentas de banco.
    const aux = await db.query<{ n: number }>(
      `select count(*)::int as n from cuentas where tipo = 'cxc' and numero is not null`
    );
    expect(aux.rows[0]!.n).toBe(0);
  });

  it("guarda el hito y lo deja nulo en todo lo demás", async () => {
    // El número venía en la columna Action de Quicken y se perdió en la importación:
    // esa columna trae la empresa en unos registros y el hito en otros (0013).
    await db.exec(
      `insert into movimientos (fecha, cuenta_id, monto, moneda, hito, origen)
       values ('2026-07-10', 'a1', 5943380, 'CLP', 3, 'prueba-hito'),
              ('2026-07-11', 'a1', -100000, 'CLP', null, 'prueba-hito')`
    );
    const r = await db.query<{ hito: number | null }>(
      `select hito from movimientos where origen = 'prueba-hito' order by fecha`
    );
    expect(r.rows.map((x) => x.hito)).toEqual([3, null]);
    await db.exec(`delete from movimientos where origen = 'prueba-hito'`);
  });

  it("fn_guardar_movimiento guarda y limpia el hito", async () => {
    const id = await db.query<{ fn_guardar_movimiento: number }>(
      `select fn_guardar_movimiento($1::jsonb)`,
      [
        JSON.stringify({
          fecha: "2026-07-10", cuenta_id: "a1", monto: 5943380, moneda: "CLP",
          estado: "conciliado", hito: 3, origen: null,
          lineas: [{ categoria_id: "banco-itau", monto: 5943380 }],
        }),
      ]
    );
    const v_id = id.rows[0]!.fn_guardar_movimiento;
    const leer1 = await db.query<{ hito: number | null }>(
      `select hito from movimientos where id = $1`, [v_id]
    );
    expect(leer1.rows[0]!.hito).toBe(3);

    // Vaciarlo tiene que dejarlo nulo, no en cero: cero no es un hito.
    await db.query(`select fn_guardar_movimiento($1::jsonb)`, [
      JSON.stringify({
        id: String(v_id), fecha: "2026-07-10", cuenta_id: "a1", monto: 5943380,
        moneda: "CLP", estado: "conciliado", hito: "",
        lineas: [{ categoria_id: "banco-itau", monto: 5943380 }],
      }),
    ]);
    const leer2 = await db.query<{ hito: number | null }>(
      `select hito from movimientos where id = $1`, [v_id]
    );
    expect(leer2.rows[0]!.hito).toBeNull();
    await db.exec(`delete from movimientos where id = ${v_id}`);
  });

  it("deja las tres vistas consultables", async () => {
    for (const v of [
      "v_lineas_expandidas",
      "v_movimientos_sin_clasificar",
      "v_lineas_categoria_inactiva",
    ]) {
      await expect(db.query(`select * from ${v} limit 1`)).resolves.toBeDefined();
    }
  });
});

describe("la moneda es la de la cuenta (§4.5)", () => {
  it("acepta un movimiento en pesos desde la cuenta en pesos", async () => {
    expect(
      await intentar(
        `insert into movimientos (fecha, empresa_id, cuenta_id, monto, moneda)
         values ('2026-08-20', 'adap', 'a1', -1000, 'CLP')`
      )
    ).toBeNull();
  });

  it("rechaza un movimiento en dólares desde la cuenta en pesos", async () => {
    // El estado que motivó la foreign key compuesta: no existe en la realidad.
    expect(
      await intentar(
        `insert into movimientos (fecha, empresa_id, cuenta_id, monto, moneda, tipo_cambio)
         values ('2026-08-20', 'adap', 'a1', -100, 'USD', 970)`
      )
    ).toMatch(/movimientos_cuenta_moneda_fk/);
  });

  it("acepta un movimiento en dólares sin tipo de cambio", async () => {
    // Las cuentas en dólares se llevan en dólares: reflejan la cartola, donde no
    // hay conversión. El TC es un parámetro del presupuesto (§4.6), no un dato
    // del movimiento — exigirlo obligaba a inventarlo para 390 movimientos
    // históricos que nunca lo tuvieron.
    expect(
      await intentar(
        `insert into movimientos (fecha, empresa_id, cuenta_id, monto, moneda)
         values ('2026-08-20', 'adap', 'a2', -100, 'USD')`
      )
    ).toBeNull();
  });

  it("rechaza una cuenta que no existe", async () => {
    expect(
      await intentar(
        `insert into movimientos (fecha, empresa_id, cuenta_id, monto, moneda)
         values ('2026-08-20', 'adap', 'no-existe', -1000, 'CLP')`
      )
    ).toMatch(/foreign key/);
  });
});

describe("las líneas del split tienen que cuadrar (§3)", () => {
  const conLineas = (id: number, lineas: string) =>
    `insert into movimientos (id, fecha, empresa_id, cuenta_id, monto, moneda)
       overriding system value values (${id}, '2026-08-14', 'adap', 'a1', -365026, 'CLP');
     insert into movimiento_lineas (movimiento_id, categoria_id, monto) values ${lineas}`;

  it("acepta el split de GTD, que cuadra", async () => {
    expect(
      await intentar(
        conLineas(9001, `(9001, 'telefonia-e-internet', -306745), (9001, 'iva-compras', -58281)`)
      )
    ).toBeNull();
  });

  it("rechaza un split que no cuadra", async () => {
    expect(
      await intentar(conLineas(9002, `(9002, 'telefonia-e-internet', -306745)`))
    ).toMatch(/suman .* pero el movimiento es/);
  });

  it("rechaza que se descuadre al editar una línea", async () => {
    expect(
      await intentar(
        conLineas(9003, `(9003, 'telefonia-e-internet', -306745), (9003, 'iva-compras', -58281)`) +
          `; update movimiento_lineas set monto = -1
             where movimiento_id = 9003 and categoria_id = 'iva-compras'`
      )
    ).toMatch(/suman .* pero el movimiento es/);
  });

  it("rechaza que se descuadre al borrar una línea", async () => {
    expect(
      await intentar(
        conLineas(9004, `(9004, 'telefonia-e-internet', -306745), (9004, 'iva-compras', -58281)`) +
          `; delete from movimiento_lineas
             where movimiento_id = 9004 and categoria_id = 'iva-compras'`
      )
    ).toMatch(/suman .* pero el movimiento es/);
  });

  it("deja borrar el movimiento entero sin trabarse con sus líneas", async () => {
    expect(
      await intentar(
        conLineas(9005, `(9005, 'telefonia-e-internet', -306745), (9005, 'iva-compras', -58281)`) +
          `; delete from movimientos where id = 9005`
      )
    ).toBeNull();
  });

  it("tolera un peso de diferencia por redondeo", async () => {
    // 306.745 × 19% = 58.281,55: la fórmula y el documento pueden diferir en 1 (§4.3).
    expect(
      await intentar(
        conLineas(9006, `(9006, 'telefonia-e-internet', -306745), (9006, 'iva-compras', -58282)`)
      )
    ).toBeNull();
  });
});

describe("la carga del histórico de Quicken", () => {
  // Prueba el camino completo de carga/1_crear_staging.sql + carga/2_promover.sql
  // con los tres casos que tiene el archivo real: un split que cuadra, un
  // movimiento sin clasificar y la provisión sin empresa ni cuenta.
  it("promueve staging a movimientos y líneas en una sola transacción", async () => {
    await db.exec(leer("carga/1_crear_staging.sql"));
    await db.exec(`
      insert into carga_movimientos (ref, fecha, empresa_id, cuenta_id, contraparte, glosa, documento, monto, moneda, estado, origen) values
        ('q1', '2026-08-14', 'adap', 'a1', 'GTD', 'Internet oficina', 'FA3109609', -365026, 'CLP', 'conciliado', 'a1.csv'),
        ('q2', '2026-08-13', 'adap', 'a1', 'Sin clasificar', '', '', -5000, 'CLP', 'conciliado', 'a1.csv'),
        ('q3', '2026-12-29', '', '', 'GAP IMA 2026', 'GAP IMA 2026', '', -100000000, 'CLP', 'proyectado', 'proy-egresos-clp.csv');
      insert into carga_lineas (mov_ref, categoria_id, monto, glosa, orden) values
        ('q1', 'telefonia-e-internet', -306745, 'Internet oficina', 0),
        ('q1', 'iva-compras', -58281, 'Internet oficina', 1),
        ('q3', 'ingreso-minimo-asegurado', -100000000, 'GAP IMA 2026', 0);
    `);

    // El promover corre begin/commit adentro: es donde se evalúa la constraint
    // diferida que valida el split. Si fallara, la transacción queda abierta y
    // abortada, y todo lo que venga después falla con un error que no dice nada
    // ("current transaction is aborted") — por eso el rollback antes de relanzar.
    try {
      await db.exec(leer("carga/2_promover.sql"));
    } catch (e) {
      await db.exec("rollback").catch(() => {});
      throw e;
    }

    const cargados = await db.query<{ n: number }>(
      `select count(*)::int as n from movimientos where origen is not null`
    );
    expect(cargados.rows[0]!.n).toBe(3);

    const gtd = await db.query<{ lineas: number; monto: string }>(
      `select count(ml.id)::int as lineas, m.monto::text as monto
       from movimientos m join movimiento_lineas ml on ml.movimiento_id = m.id
       where m.contraparte = 'GTD' group by m.monto`
    );
    expect(gtd.rows[0]).toEqual({ lineas: 2, monto: "-365026" });

    // El sin clasificar entra sin líneas y queda visible para reasignarlo (§11).
    const pendientes = await db.query<{ contraparte: string }>(
      `select contraparte from v_movimientos_sin_clasificar where origen = 'a1.csv'`
    );
    expect(pendientes.rows).toEqual([{ contraparte: "Sin clasificar" }]);

    // La provisión entra con empresa y cuenta en null, sin inventarle ninguna.
    const bolsa = await db.query<{ empresa_id: null; cuenta_id: null }>(
      `select empresa_id, cuenta_id from movimientos where contraparte = 'GAP IMA 2026'`
    );
    expect(bolsa.rows[0]).toEqual({ empresa_id: null, cuenta_id: null });

    // Las tablas de paso se borran solas.
    const quedan = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables
       where table_name in ('carga_movimientos', 'carga_lineas')`
    );
    expect(quedan.rows[0]!.n).toBe(0);

    await db.exec(`delete from movimientos where origen is not null`);
  });

  it("promueve igual si el staging quedó con todas las columnas en text", async () => {
    // Es lo que arma el importador de CSV del Table Editor cuando crea la tabla
    // él mismo: todo text. Sin los casts explícitos el insert falla con "column
    // monto is of type numeric but expression is of type text".
    await db.exec(`
      create table carga_movimientos (
        ref text, fecha text, empresa_id text, cuenta_id text, contraparte text,
        glosa text, documento text, monto text, moneda text, estado text, origen text);
      create table carga_lineas (
        mov_ref text, categoria_id text, monto text, glosa text, orden text);
      insert into carga_movimientos values
        ('t1', '2026-08-14', 'adap', 'a1', 'GTD', 'Internet oficina', 'FA3109609', '-365026', 'CLP', 'conciliado', 'a1.csv');
      insert into carga_lineas values
        ('t1', 'telefonia-e-internet', '-306745', 'Internet oficina', '0'),
        ('t1', 'iva-compras', '-58281', 'Internet oficina', '1');
    `);
    try {
      await db.exec(leer("carga/2_promover.sql"));
    } catch (e) {
      await db.exec("rollback").catch(() => {});
      throw e;
    }
    const r = await db.query<{ monto: string; lineas: number }>(
      `select m.monto::text as monto, count(ml.id)::int as lineas
       from movimientos m join movimiento_lineas ml on ml.movimiento_id = m.id
       where m.origen = 'a1.csv' group by m.monto`
    );
    expect(r.rows[0]).toEqual({ monto: "-365026", lineas: 2 });
    await db.exec(`delete from movimientos where origen is not null`);
  });

  it("se puede volver a crear el staging sobre restos de un intento previo", async () => {
    // Un intento fallido puede dejar una de las dos tablas y la otra no; ahí el
    // create fallaba con "ya existe" y había que ir a borrarla a mano.
    await db.exec(leer("carga/1_crear_staging.sql"));
    await db.exec(`drop table carga_movimientos`); // deja solo carga_lineas
    await expect(db.exec(leer("carga/1_crear_staging.sql"))).resolves.toBeDefined();
    await db.exec(`drop table carga_lineas; drop table carga_movimientos;`);
  });

  it("se niega a promover tablas de paso vacías", async () => {
    // Sin la guarda esto "funcionaba": cero filas insertadas, tablas de paso
    // borradas y ningún aviso. El siguiente intento fallaba con "la relación
    // carga_movimientos no existe", que no dice nada sobre la causa real.
    await db.exec(leer("carga/1_crear_staging.sql"));
    let error: string | null = null;
    try {
      await db.exec(leer("carga/2_promover.sql"));
    } catch (e) {
      await db.exec("rollback").catch(() => {});
      error = (e as Error).message;
    }
    expect(error).toMatch(/tablas de paso están vacías/);

    // Y no se llevó por delante las tablas de paso: siguen ahí para importar.
    const quedan = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables
       where table_name in ('carga_movimientos', 'carga_lineas')`
    );
    expect(quedan.rows[0]!.n).toBe(2);
    await db.exec(`drop table carga_lineas; drop table carga_movimientos;`);
  });
});

describe("fn_guardar_movimiento", () => {
  const guardar = (p: object) =>
    intentar(`select fn_guardar_movimiento('${JSON.stringify(p).replace(/'/g, "''")}'::jsonb)`);

  const gtd = {
    fecha: "2026-08-14",
    empresa_id: "adap",
    cuenta_id: "a1",
    contraparte: "GTD",
    monto: -365026,
    moneda: "CLP",
    estado: "conciliado",
    lineas: [
      { categoria_id: "telefonia-e-internet", monto: -306745, glosa: "Internet oficina" },
      { categoria_id: "iva-compras", monto: -58281, glosa: "Internet oficina" },
    ],
  };

  it("crea el movimiento con sus líneas en una transacción", async () => {
    expect(await guardar(gtd)).toBeNull();
    const r = await db.query<{ n: number; monto: string }>(
      `select count(ml.id)::int as n, m.monto::text as monto
       from movimientos m join movimiento_lineas ml on ml.movimiento_id = m.id
       where m.contraparte = 'GTD' group by m.monto`
    );
    expect(r.rows[0]).toEqual({ n: 2, monto: "-365026" });
  });

  it("reemplaza las líneas al reclasificar, sin pasar por un estado descuadrado", async () => {
    // Es la razón de existir de la función: con delete e insert por separado, la
    // primera llamada dejaría el movimiento con una sola línea y la constraint
    // lo rechazaría antes de que llegara la segunda.
    const id = (
      await db.query<{ id: string }>(
        `select id::text as id from movimientos where contraparte = 'GTD'`
      )
    ).rows[0]!.id;

    expect(
      await guardar({
        ...gtd,
        id,
        lineas: [
          { categoria_id: "gastos-sistemas-digitales", monto: -306745, glosa: "reclasificado" },
          { categoria_id: "iva-compras", monto: -58281, glosa: "reclasificado" },
        ],
      })
    ).toBeNull();

    const subs = await db.query<{ categoria_id: string }>(
      `select categoria_id from movimiento_lineas
       where movimiento_id = ${id} order by orden`
    );
    expect(subs.rows.map((s) => s.categoria_id)).toEqual([
      "gastos-sistemas-digitales",
      "iva-compras",
    ]);
  });

  it("respeta el orden de las líneas que llega en el jsonb", async () => {
    // El orden es dato: el IVA va después del neto, la retención después del bruto.
    const id = (
      await db.query<{ id: string }>(
        `select id::text as id from movimientos where contraparte = 'GTD'`
      )
    ).rows[0]!.id;
    const r = await db.query<{ orden: number }>(
      `select orden from movimiento_lineas where movimiento_id = ${id} order by orden`
    );
    expect(r.rows.map((x) => x.orden)).toEqual([0, 1]);
  });

  it("sigue rechazando un split que no cuadra", async () => {
    expect(
      await guardar({
        ...gtd,
        contraparte: "GTD descuadrado",
        lineas: [{ categoria_id: "telefonia-e-internet", monto: -1, glosa: null }],
      })
    ).toMatch(/suman .* pero el movimiento es/);
  });

  it("deja el movimiento sin líneas cuando no se le pasa ninguna", async () => {
    // Así se representa "sin clasificar" (§3): no hay línea sin categoría.
    expect(
      await guardar({ ...gtd, contraparte: "Sin clasificar", lineas: [] })
    ).toBeNull();
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from v_movimientos_sin_clasificar
       where contraparte = 'Sin clasificar'`
    );
    expect(r.rows[0]!.n).toBe(1);
  });

  it("falla si el movimiento a actualizar no existe", async () => {
    expect(await guardar({ ...gtd, id: 999999 })).toMatch(/No existe el movimiento/);
  });

  it("guarda el número del documento y deja buscar por él", async () => {
    expect(await guardar({ ...gtd, contraparte: "GTD con documento", documento: "FA3109609" }))
      .toBeNull();
    const r = await db.query<{ documento: string }>(
      `select documento from movimientos where contraparte = 'GTD con documento'`
    );
    expect(r.rows[0]).toEqual({ documento: "FA3109609" });
    await db.exec(`delete from movimientos where contraparte = 'GTD con documento'`);
  });

  it("acepta una proyección sin empresa ni cuenta", async () => {
    expect(
      await guardar({
        fecha: "2026-12-29",
        empresa_id: null,
        cuenta_id: null,
        contraparte: "GAP IMA 2026",
        monto: -100000000,
        moneda: "CLP",
        estado: "proyectado",
        lineas: [{ categoria_id: "ingreso-minimo-asegurado", monto: -100000000, glosa: null }],
      })
    ).toBeNull();
    await db.exec(`delete from movimientos where contraparte in
      ('GTD', 'Sin clasificar', 'GAP IMA 2026', 'GTD descuadrado')`);
  });
});

describe("quién puede entrar", () => {
  /** Corre una consulta haciéndose pasar por un correo, como hace PostgREST. */
  const como = async (email: string | null): Promise<boolean> => {
    const claims = email ? JSON.stringify({ email }) : "{}";
    const r = await db.query<{ ok: boolean }>(
      `select fn_es_usuario_autorizado() as ok
       from (select set_config('request.jwt.claims', '${claims}', true)) _`
    );
    return r.rows[0]!.ok;
  };

  it("deja entrar a las tres personas de administración", async () => {
    for (const email of [
      "matias.espinoza@adapsysgroup.com",
      "litsy.verasay@adapsysgroup.com",
      "patricia.alarcon@adapsysgroup.com",
    ]) {
      expect(await como(email)).toBe(true);
    }
  });

  it("no le basta con tener correo corporativo", async () => {
    // Este es el agujero que cierra la migración: antes entraba cualquiera de la
    // empresa y veía los saldos de las cinco sociedades y los sueldos por persona.
    expect(await como("otra.persona@adapsysgroup.com")).toBe(false);
  });

  it("no deja entrar a un correo de fuera aunque esté en la lista", async () => {
    // Dos filtros independientes: una fila mal agregada no alcanza.
    await db.exec(
      `insert into usuarios_autorizados (email, nombre) values ('alguien@gmail.com', 'Alguien')`
    );
    expect(await como("alguien@gmail.com")).toBe(false);
    await db.exec(`delete from usuarios_autorizados where email = 'alguien@gmail.com'`);
  });

  it("desactivar a alguien le quita el acceso sin borrar el registro", async () => {
    await db.exec(
      `update usuarios_autorizados set activo = false where email = 'litsy.verasay@adapsysgroup.com'`
    );
    expect(await como("litsy.verasay@adapsysgroup.com")).toBe(false);
    // El registro sigue: es lo que se pregunta después de un incidente.
    expect(await contar("usuarios_autorizados")).toBe(3);
    await db.exec(
      `update usuarios_autorizados set activo = true where email = 'litsy.verasay@adapsysgroup.com'`
    );
    expect(await como("litsy.verasay@adapsysgroup.com")).toBe(true);
  });

  it("sin sesión no entra nadie", async () => {
    expect(await como(null)).toBe(false);
  });
});

describe("qué entra al control presupuestario (§4.6)", () => {
  it("deja fuera lo que no es gasto que se decida presupuestar", async () => {
    const r = await db.query<{ id: string }>(
      `select id from grupos where not controlado order by id`
    );
    expect(r.rows.map((c) => c.id)).toEqual([
      "4-impuestos",
      "5-bancos",
      "6-prestamos-bancarios",
      "7-inversiones",
      "8-relacionados-y-socios",
    ]);
  });

  it("el resto sí se controla", async () => {
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from grupos where controlado`
    );
    expect(r.rows[0]!.n).toBe(11);
  });
});

describe("presupuesto mensual", () => {
  const meses = (anio: number, sub: string, montos: number[]) =>
    `insert into presupuesto_meses (anio, categoria_id, mes, monto) values ` +
    montos.map((m, i) => `(${anio}, '${sub}', ${i + 1}, ${m})`).join(",");

  it("guarda un monto por mes y el anual es su suma", async () => {
    expect(await intentar(meses(2026, "arriendo-oficina", Array(12).fill(8_991_000)))).toBeNull();
    const r = await db.query<{ anual: string; ytd: string }>(
      `select sum(monto)::text as anual,
              sum(monto) filter (where mes <= 3)::text as ytd
       from presupuesto_meses where anio = 2026 and categoria_id = 'arriendo-oficina'`
    );
    expect(r.rows[0]).toEqual({ anual: "107892000", ytd: "26973000" });
  });

  it("no deja repetir el mismo mes de la misma línea", async () => {
    // La clave primaria es (año, categoría, mes): sin ella una carga repetida
    // duplicaría el presupuesto sin que nada avisara.
    expect(await intentar(meses(2026, "arriendo-oficina", [1]))).toMatch(/duplicate key/);
  });

  it("rechaza un mes fuera de rango", async () => {
    expect(
      await intentar(
        `insert into presupuesto_meses (anio, categoria_id, mes, monto)
         values (2026, 'sueldos', 13, 1)`
      )
    ).toMatch(/presupuesto_meses_mes_check/);
  });

  it("rechaza una categoría que no existe", async () => {
    expect(
      await intentar(
        `insert into presupuesto_meses (anio, categoria_id, mes, monto)
         values (2026, 'no-existe', 1, 1)`
      )
    ).toMatch(/foreign key/);
  });

  it("fn_guardar_presupuesto graba los doce meses en el mes que corresponde", async () => {
    // El primer elemento del arreglo es enero. Una versión de esta función corría
    // el índice y enero se perdía en silencio: el anual quedaba bien salvo por un
    // mes, y el acumulado a enero daba cero.
    const p = {
      anio: 2027,
      categoria_id: "sueldos",
      responsable: "Finanzas",
      nota: "",
      monto_anterior: 0,
      meses: [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200],
    };
    expect(
      await intentar(`select fn_guardar_presupuesto('${JSON.stringify(p)}'::jsonb)`)
    ).toBeNull();

    const r = await db.query<{ mes: number; monto: string }>(
      `select mes, monto::text from presupuesto_meses
       where anio = 2027 and categoria_id = 'sueldos' order by mes`
    );
    expect(r.rows).toHaveLength(12);
    expect(r.rows[0]).toEqual({ mes: 1, monto: "100" });
    expect(r.rows[11]).toEqual({ mes: 12, monto: "1200" });

    const meta = await db.query<{ responsable: string }>(
      `select responsable from presupuesto where anio = 2027 and categoria_id = 'sueldos'`
    );
    expect(meta.rows[0]).toEqual({ responsable: "Finanzas" });
  });

  it("guardar dos veces reemplaza, no acumula", async () => {
    const p = { anio: 2027, categoria_id: "sueldos", meses: [7] };
    expect(
      await intentar(`select fn_guardar_presupuesto('${JSON.stringify(p)}'::jsonb)`)
    ).toBeNull();
    const r = await db.query<{ n: number; total: string }>(
      `select count(*)::int as n, sum(monto)::text as total from presupuesto_meses
       where anio = 2027 and categoria_id = 'sueldos'`
    );
    expect(r.rows[0]).toEqual({ n: 1, total: "7" });
    await db.exec(`delete from presupuesto_meses where anio = 2027;
                   delete from presupuesto where anio = 2027;`);
  });

  it("el mismo año de otra línea convive sin chocar", async () => {
    expect(await intentar(meses(2026, "sueldos", Array(12).fill(1000)))).toBeNull();
    expect(await contar("presupuesto_meses")).toBe(24);
    await db.exec(`delete from presupuesto_meses`);
  });
});

describe("dominios cerrados", () => {
  it("rechaza un estado que no existe", async () => {
    expect(
      await intentar(
        `insert into movimientos (fecha, empresa_id, cuenta_id, monto, moneda, estado)
         values ('2026-08-20', 'adap', 'a1', -1000, 'CLP', 'inventado')`
      )
    ).toMatch(/estado_check/);
  });

  it("rechaza un grupo de empresa que no existe", async () => {
    // El seed decía 'Empresas relacionadas' y el check solo acepta 'Relacionadas':
    // este test existe porque ese desajuste ya rompió una vez.
    expect(
      await intentar(
        `insert into empresas (id, nombre, corto, grupo) values ('x', 'X', 'X', 'Empresas relacionadas')`
      )
    ).toMatch(/grupo_check/);
  });

  it("rechaza una naturaleza que no existe", async () => {
    expect(
      await intentar(
        `insert into categorias (id, grupo_id, nombre, naturaleza)
         values ('z', '4-impuestos', 'Z', 'inventada')`
      )
    ).toMatch(/naturaleza_check/);
  });
});

describe("el registro de control", () => {
  it("existe como cuenta, en dólares y de CLA ADAPTACIÓN", async () => {
    const r = await db.query<{ tipo: string; moneda: string; empresa_id: string; numero: string | null }>(
      `select tipo, moneda, empresa_id, numero from cuentas where id = 'p1'`
    );
    expect(r.rows[0]).toEqual({
      tipo: "control",
      moneda: "USD",
      empresa_id: "adap",
      // No existe en ningún banco: no puede pagar una nómina (§10).
      numero: null,
    });
  });

  it("no es principal de nadie: la principal determina dónde nace un movimiento", async () => {
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from cuentas where tipo = 'control' and principal`
    );
    expect(r.rows[0]!.n).toBe(0);
  });

  it("el tipo sigue siendo un dominio cerrado", async () => {
    // Ampliar el check es exactamente donde se cuela un tipo escrito a mano que
    // después ninguna vista sabe tratar.
    expect(
      await intentar(
        `insert into cuentas (id, empresa_id, nombre, moneda, tipo, saldo_inicial)
         values ('zz', 'adap', 'Z', 'CLP', 'inventado', 0)`
      )
    ).toMatch(/cuentas_tipo_check/);
  });

  it("los neteos ya cargados en la cuenta dólar se quedan donde están", async () => {
    // Son la transferencia, no el registro. Si la migración los hubiera movido a
    // 'p1' desaparecerían del flujo, y esa plata sí salió del banco.
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n
         from movimiento_lineas l
         join movimientos m on m.id = l.movimiento_id
         join cuentas c on c.id = m.cuenta_id
        where l.categoria_id = 'cuenta-corriente-peru-chile'
          and c.tipo = 'control'`
    );
    expect(r.rows[0]!.n).toBe(0);
  });
});


describe("el presupuesto se ajusta dejando registro", () => {
  // Un año propio y lejano: estos tests se encadenan —cargan, aprueban, ajustan—
  // y compartir año con otro los haría depender del orden en que corran.
  const LINEA = (motivo: string | null, monto: number) =>
    JSON.stringify({
      anio: 2099,
      categoria_id: "arriendo-oficina",
      meses: Array(12).fill(monto),
      ...(motivo === null ? {} : { motivo }),
    });

  it("mientras el año no está aprobado se edita sin pedir nada", async () => {
    await db.exec(`select fn_guardar_presupuesto('${LINEA(null, 100)}'::jsonb)`);
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from presupuesto_meses where anio = 2099`
    );
    expect(r.rows[0]!.n).toBe(12);
    // Y no anota nada: no hay contra qué comparar todavía.
    const c = await db.query<{ n: number }>(
      `select count(*)::int as n from presupuesto_cambios where anio = 2099`
    );
    expect(c.rows[0]!.n).toBe(0);
  });

  it("aprobar congela los doce meses", async () => {
    await db.exec(`select fn_aprobar_presupuesto(2099)`);
    const r = await db.query<{ n: number; total: number }>(
      `select count(*)::int as n, sum(monto)::int as total
         from presupuesto_inicial where anio = 2099`
    );
    expect(r.rows[0]).toEqual({ n: 12, total: 1200 });
  });

  it("no se aprueba dos veces: la línea base dejaría de ser la aprobada", async () => {
    expect(await intentar(`select fn_aprobar_presupuesto(2099)`)).toMatch(/ya está aprobado/);
  });

  it("con el año aprobado, un cambio sin motivo se rechaza", async () => {
    expect(await intentar(`select fn_guardar_presupuesto('${LINEA(null, 200)}'::jsonb)`))
      .toMatch(/necesita decir por qué/);
  });

  it("con motivo, anota una fila por mes que cambió", async () => {
    await db.exec(
      `select fn_guardar_presupuesto('${LINEA("GTD renegociado", 200)}'::jsonb)`
    );
    const r = await db.query<{ n: number; antes: number; despues: number }>(
      `select count(*)::int as n, min(antes)::int as antes, min(despues)::int as despues
         from presupuesto_cambios where anio = 2099`
    );
    expect(r.rows[0]).toEqual({ n: 12, antes: 100, despues: 200 });
  });

  it("y el inicial sigue diciendo lo que se aprobó", async () => {
    // Es la razón de existir de la tabla: el ajuste no puede borrar el respaldo.
    const r = await db.query<{ total: number }>(
      `select sum(monto)::int as total from presupuesto_inicial where anio = 2099`
    );
    expect(r.rows[0]!.total).toBe(1200);
  });

  it("un mes que no cambió no deja fila", async () => {
    // Si anotara los doce siempre, la bitácora diría que se ajustó todo el año
    // cada vez que alguien corrige un mes.
    const antes = await db.query<{ n: number }>(
      `select count(*)::int as n from presupuesto_cambios where anio = 2099`
    );
    const meses = [...Array(11).fill(200), 500];
    await db.exec(
      `select fn_guardar_presupuesto('${JSON.stringify({
        anio: 2099,
        categoria_id: "arriendo-oficina",
        meses,
        motivo: "Aguinaldo de diciembre",
      })}'::jsonb)`
    );
    const despues = await db.query<{ n: number }>(
      `select count(*)::int as n from presupuesto_cambios where anio = 2099`
    );
    expect(despues.rows[0]!.n - antes.rows[0]!.n).toBe(1);
  });
});


describe("los cargos", () => {
  it("Sueldos queda marcada para llevarse por cargos", async () => {
    const r = await db.query<{ por_cargos: boolean }>(
      `select por_cargos from categorias where id = 'sueldos'`
    );
    expect(r.rows[0]?.por_cargos).toBe(true);
  });

  it("y es la única: no se toca el resto del catálogo", async () => {
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from categorias where por_cargos`
    );
    expect(r.rows[0]!.n).toBe(1);
  });

  it("una subcategoría puede llevar quién la ocupa, y puede no llevarlo", async () => {
    // Un cargo vacante existe, se presupuesta y todavía no lo ocupa nadie.
    await db.exec(`
      insert into subcategorias (id, categoria_id, nombre, titular)
      values ('cargo-con', 'sueldos', 'Especialista de Finanzas', 'Quien sea'),
             ('cargo-sin', 'sueldos', 'Analista de Datos', null)
    `);
    const r = await db.query<{ id: string; titular: string | null }>(
      `select id, titular from subcategorias where id like 'cargo-%' order by id`
    );
    expect(r.rows.map((x) => x.titular)).toEqual(["Quien sea", null]);
  });

  it("cambiar quién ocupa el cargo no cambia el nombre del cargo", async () => {
    // Es la razón de que sean dos columnas: el cargo es lo que se compara contra
    // el año pasado, y si fueran lo mismo, al irse alguien el histórico del
    // presupuesto pasaría a llamarse por otra persona.
    await db.exec(`update subcategorias set titular = 'Otra persona' where id = 'cargo-con'`);
    const r = await db.query<{ nombre: string; titular: string }>(
      `select nombre, titular from subcategorias where id = 'cargo-con'`
    );
    expect(r.rows[0]).toEqual({ nombre: "Especialista de Finanzas", titular: "Otra persona" });
  });
});


describe("generar la proyección de un año", () => {
  const UNO = (fecha: string, monto: number) => ({
    fecha,
    empresa_id: "adap",
    cuenta_id: "a1",
    contraparte: "GTD",
    glosa: "Internet oficina",
    monto,
    moneda: "CLP",
    lineas: [{ categoria_id: "arriendo-oficina", monto }],
  });

  it("crea los movimientos y los deja proyectados", async () => {
    // El estado lo fija la función y no el payload: una llamada mal armada no
    // puede meter movimientos como si ya hubieran ocurrido.
    const n = await db.query<{ fn_generar_proyeccion: number }>(
      `select fn_generar_proyeccion('${JSON.stringify({
        anio: 2099,
        movimientos: [UNO("2099-03-14", -1000), UNO("2099-04-14", -1000)],
      })}'::jsonb)`
    );
    expect(n.rows[0]!.fn_generar_proyeccion).toBe(2);

    const r = await db.query<{ n: number; estados: string }>(
      `select count(*)::int as n, string_agg(distinct estado, ',') as estados
         from movimientos where origen = 'proyeccion-2099'`
    );
    expect(r.rows[0]).toEqual({ n: 2, estados: "proyectado" });
  });

  it("rehacerla reemplaza solo lo suyo", async () => {
    await db.exec(`select fn_generar_proyeccion('${JSON.stringify({
      anio: 2099,
      movimientos: [UNO("2099-05-14", -2000)],
    })}'::jsonb)`);
    const r = await db.query<{ n: number; total: number }>(
      `select count(*)::int as n, sum(monto)::int as total
         from movimientos where origen = 'proyeccion-2099'`
    );
    expect(r.rows[0]).toEqual({ n: 1, total: -2000 });
  });

  it("no toca lo que alguien cargó a mano", async () => {
    // Es la razón de borrar por origen y no por año: si rehacer la proyección
    // borrara lo escrito a mano, nadie se atrevería a rehacerla.
    await db.exec(`
      insert into movimientos (fecha, empresa_id, cuenta_id, monto, moneda, estado)
      values ('2099-06-01', 'adap', 'a1', -777, 'CLP', 'proyectado')
    `);
    await db.exec(`select fn_generar_proyeccion('${JSON.stringify({
      anio: 2099,
      movimientos: [UNO("2099-07-14", -3000)],
    })}'::jsonb)`);
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from movimientos
        where fecha >= '2099-01-01' and origen is null`
    );
    expect(r.rows[0]!.n).toBe(1);
  });

  it("las líneas cuadran con el monto o no entra nada", async () => {
    // La constraint es diferida: se evalúa al cerrar la transacción. Si no
    // cuadrara, se perdería la proyección entera y no media.
    expect(
      await intentar(`select fn_generar_proyeccion('${JSON.stringify({
        anio: 2098,
        movimientos: [
          {
            fecha: "2098-03-14",
            empresa_id: "adap",
            cuenta_id: "a1",
            monto: -1000,
            moneda: "CLP",
            lineas: [{ categoria_id: "arriendo-oficina", monto: -400 }],
          },
        ],
      })}'::jsonb)`)
    ).toBeTruthy();
  });
});
