"use client";

// Movimientos — registro único de todas las empresas (§6). Empresa y categoría
// editables inline, editor de splits desplegable, y separador visual donde la lista
// pasa del pasado al futuro.

import { Fragment, useEffect, useMemo, useState } from "react";
import { useTesoreria } from "@/components/estado/ProveedorTesoreria";
import type { Movimiento } from "@/lib/tipos";
import { ConfirmarMovida } from "./ConfirmarMovida";
import { descuadre, enCLP } from "@/lib/dominio";
import { cabeceraDeRegistro, claveDeCuenta, esRegistroConSaldo } from "@/lib/registros";
import { saldosCorrientes } from "@/lib/saldos";
import { diasDeAtraso, estaVencido } from "@/lib/vencidos";
import { pasoDe } from "@/lib/cobranza";
import {
  alternarOrden,
  ordenDeEntrada,
  ordenarMovimientos,
  type ColumnaOrden,
} from "@/lib/orden";
import { clp, conMoneda, montoEn, usd } from "@/lib/formato";
import { HOY, fechaCorta } from "@/lib/fechas";
import {
  Cabecera,
  Nota,
  Pill,
  SaldoCabecera,
  TablaFantasma,
  Vacio,
  clases,
} from "@/components/ui/primitivas";
import { SelectorCategoria } from "@/components/ui/SelectorCategoria";
import { MenuContextual, type Punto } from "@/components/ui/MenuContextual";
import { ConfirmarBorrado } from "./ConfirmarBorrado";
import { EditorMovimiento } from "./EditorMovimiento";
import { FormaNuevo } from "./FormaNuevo";
import { BarraSeleccion, CasillaFila, useSeleccion } from "@/components/ui/seleccion";
import cssSel from "@/components/ui/seleccion.module.css";
import css from "./movimientos.module.css";
import tabla from "@/components/ui/tabla.module.css";

// `orden: null` = columna no ordenable. La última columna son los botones de
// acción y no tiene encabezado.
type Columna = { titulo: string; orden: ColumnaOrden | null; num?: boolean };

const columnas = (conSaldo: boolean, conEstado: boolean): Columna[] => [
  { titulo: "", orden: null },
  { titulo: "Fecha", orden: "fecha" },
  { titulo: "Empresa", orden: "cuenta" },
  { titulo: "Proveedor / Cliente", orden: "contraparte" },
  { titulo: "Glosa", orden: "glosa" },
  { titulo: "Categoría", orden: "categoria" },
  { titulo: "Monto", orden: "monto", num: true },
  // El saldo no se ordena: es el saldo DESPUÉS de ese movimiento, un dato del
  // punto en el tiempo. Ordenarlo por su valor no significaría nada.
  ...(conSaldo ? [{ titulo: "Saldo", orden: null, num: true } as Columna] : []),
  ...(conEstado ? [{ titulo: "Estado", orden: null } as Columna] : []),
  { titulo: "", orden: null },
];

export function Registro() {
  const {
    movimientosFiltrados,
    cuentas,
    tc,
    tasas,
    setTasas,
    editarMovimiento,
    editarLinea,
    agregarLinea,
    cambiarCuenta,
    cambiarEmpresa,
    empresas,
    pagar,
    avanzarCobranza,
    duplicarMovimiento,
    borrarMovimiento,
    puedeEditar,
    registroSeleccionado,
    catalogo,
    cargando,
  } = useTesoreria();

  const cuentasBanco = useMemo(() => cuentas.filter((c) => c.tipo === "banco"), [cuentas]);

  /** ¿Vive en una cuenta del banco? Ahí la cuenta manda sobre la empresa; en las
   *  auxiliares es al revés (§2). */
  const enCuentaDeBanco = (m: { cuenta_id: string | null }) =>
    cuentasBanco.some((c) => c.id === m.cuenta_id);

  /**
   * La empresa a la que se imputa el gasto cuando no es la dueña de la cuenta.
   *
   * Pasa poco y es real: de la cuenta de CLA ADAPTACIÓN salen la patente comercial
   * del inmueble de Santa María y las contribuciones de los roles de CLA
   * CONSULTING. En la cartola la columna muestra la cuenta —la cuenta manda (§2)—
   * así que ese dato quedaba guardado y sin aparecer en ninguna parte. Invisible y
   * actuando, que es la peor combinación: filtraba la fila y nada explicaba por qué.
   */
  const empresaImputada = (m: Movimiento) => {
    if (m.empresa_id === null) return null;
    const cuenta = cuentasBanco.find((c) => c.id === m.cuenta_id);
    return cuenta && cuenta.empresa_id !== m.empresa_id
      ? catalogo.empresaDe(m.empresa_id)
      : null;
  };

  // El movimiento que está esperando confirmación para cambiarse de cuenta.
  const [porMover, setPorMover] = useState<{ m: Movimiento; cuenta_id: string } | null>(null);
  const [busqueda, setBusqueda] = useState("");
  const [soloPendiente, setSoloPendiente] = useState(true);

  // Abrir una cuenta del banco apaga "solo pendiente". Esa vista es la cartola —
  // exactamente lo ya conciliado— así que los dos filtros juntos se anulan y la
  // tabla queda vacía, que es lo peor que puede hacer: parece que la cuenta no
  // tiene movimientos. Lo mismo vale para un registro de control, donde todo lo
  // anotado ya ocurrió en el otro país.
  const conSaldo = esRegistroConSaldo(registroSeleccionado, cuentas);

  // El saldo corriente solo aparece con una de esas cuentas abierta: es el saldo
  // DE esa cuenta. Sobre movimientos de varias cuentas no sería el saldo de nada.
  const cuentaAbierta = conSaldo
    ? cuentas.find((c) => claveDeCuenta(c.id) === registroSeleccionado)
    : undefined;

  // Sobre todos los movimientos del registro abierto, no sobre los que se ven: con
  // la lista del buscador el saldo cambiaría con lo que uno escribe y se vería
  // igual de correcto. Y tiene que ser ésta y no `movimientos`, que deja fuera los
  // registros de control (§10): con esa lista el saldo del registro de Perú daría
  // cero por más movimientos que tuviera.
  const saldos = useMemo(
    () => (cuentaAbierta ? saldosCorrientes(cuentaAbierta, movimientosFiltrados) : null),
    [cuentaAbierta, movimientosFiltrados]
  );

  /**
   * La columna de estado solo aparece cuando dice algo.
   *
   * Lleva dos cosas distintas: la pastilla con el estado y el botón que avanza la
   * cobranza —facturar, cobrar, marcar pagado—. En un registro los movimientos
   * comparten estado casi siempre: una cuenta del banco es toda `conciliado` y la
   * cartera es toda `proyectado`, así que la pastilla repite la misma palabra en
   * doscientas filas sin distinguir ninguna.
   *
   * No hace falta: si en la cuenta hay algo que no corresponde, el saldo no cuadra
   * contra la cartola, que es donde de verdad se nota.
   *
   * Así que la pastilla aparece cuando los estados **difieren** —y entonces sí
   * señala cuál es cuál— y la columna entera desaparece cuando además no hay
   * ninguna acción que ofrecer. Es derivado, no una opción: si un `pagado` se
   * cuela en una cuenta del banco, la columna vuelve sola y esa fila resalta.
   */
  const { conEstado, conPastilla } = useMemo(() => {
    const estados = new Set(movimientosFiltrados.map((m) => m.estado));
    const hayAcciones = movimientosFiltrados.some((m) => {
      const p = pasoDe(m, cuentas);
      return p.accion !== "ninguna" || p.motivo !== null;
    });
    return { conEstado: estados.size > 1 || hayAcciones, conPastilla: estados.size > 1 };
  }, [movimientosFiltrados, cuentas]);

  const COLUMNAS = useMemo(
    () => columnas(saldos !== null, conEstado),
    [saldos, conEstado]
  );

  const cabecera = useMemo(
    () =>
      registroSeleccionado
        ? cabeceraDeRegistro(registroSeleccionado, cuentas, movimientosFiltrados)
        : null,
    [registroSeleccionado, cuentas, movimientosFiltrados]
  );

  // Sobre los movimientos del registro abierto, no sobre los que se ven: el
  // contador tiene que decir cuántos hay, no cuántos quedaron tras el buscador.
  const vencidos = useMemo(
    () => movimientosFiltrados.filter((m) => estaVencido(m, HOY)).length,
    [movimientosFiltrados]
  );
  useEffect(() => {
    setSoloPendiente(!conSaldo);
    setOrden(ordenDeEntrada(conSaldo));
  }, [conSaldo, registroSeleccionado]);

  const [soloVencidos, setSoloVencidos] = useState(false);
  const [nuevo, setNuevo] = useState(false);
  const [abiertos, setAbiertos] = useState<string[]>([]);
  const [orden, setOrden] = useState(() => ordenDeEntrada(false));


  const lista = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    const filtrados = movimientosFiltrados
      .filter((m) => {
        // El prototipo filtraba solo por fecha ("desde hoy"), y eso escondía las
        // facturas con fecha pasada que siguen impagas — justo las que hay que
        // accionar. Acá el filtro oculta el histórico ya cerrado, no lo pendiente.
        if (soloVencidos && !estaVencido(m, HOY)) return false;
        if (soloPendiente && m.fecha < HOY && m.estado === "conciliado") return false;
        if (!q) return true;
        // También por número de documento: "¿la 273 ya la pagaron?" es la
        // pregunta más frecuente de cobranza.
        return (
          (m.contraparte ?? "").toLowerCase().includes(q) ||
          (m.glosa ?? "").toLowerCase().includes(q) ||
          (m.documento ?? "").toLowerCase().includes(q)
        );
      })
      .slice();
    return ordenarMovimientos(filtrados, orden, tc, {
      // Las etiquetas son las mismas que se muestran en la fila: ordenar por algo
      // distinto de lo que se ve es la forma más rápida de que nadie confíe en el
      // orden.
      cuenta: (m) => {
        const c = cuentasBanco.find((x) => x.id === m.cuenta_id);
        return c ? `${catalogo.empresaDe(c.empresa_id).nombre} ${c.moneda}` : "";
      },
      // Vacío para los sin clasificar, no "Sin clasificar": así caen al final de
      // la columna en los dos sentidos, agrupados y fáciles de encontrar, en vez
      // de quedar sueltos entre la S y la T del catálogo.
      categoria: (m) => {
        if (m.lineas.length > 1) return `Split · ${m.lineas.length} líneas`;
        const linea = m.lineas[0];
        return linea ? catalogo.categoriaDe(linea.categoria_id).nombre : "";
      },
    });
  }, [movimientosFiltrados, busqueda, soloPendiente, soloVencidos, orden, tc, cuentasBanco, catalogo]);

  const alternar = (id: string) =>
    setAbiertos(abiertos.includes(id) ? abiertos.filter((x) => x !== id) : [...abiertos, id]);

  /** Dónde se abrió el menú de botón derecho y sobre cuál movimiento. */
  const [menu, setMenu] = useState<{ punto: Punto; movimiento: Movimiento } | null>(null);
  const [borrando, setBorrando] = useState<Movimiento | null>(null);

  const abrir = (id: string) => setAbiertos((p) => (p.includes(id) ? p : [...p, id]));

  const seleccion = useSeleccion(useMemo(() => lista.map((m) => m.id), [lista]));
  const seleccionados = useMemo(
    () => lista.filter((m) => seleccion.tiene(m.id)),
    [lista, seleccion]
  );

  return (
    <>
      {/* Con un registro abierto el título es el nombre del registro y al lado va
          su saldo, como en Quicken: es lo que permite saber en qué cuenta se está
          parado sin tener que leer la barra lateral. */}
      <Cabecera
        titulo={cabecera?.nombre ?? "Movimientos"}
        bajada={
          cabecera?.bajada ??
          "Registro único de todas las empresas. La empresa y la categoría se editan en la misma fila; los splits se abren para ver y ajustar sus líneas."
        }
        derecha={
          cabecera && (
            <SaldoCabecera
              rotulo={cabecera.rotulo}
              texto={conMoneda(cabecera.monto, cabecera.moneda)}
              negativo={cabecera.monto < 0}
              cargando={cargando}
            />
          )
        }
      />

      <div className={css.barra}>
        <input
          value={busqueda}
          onChange={(e) => setBusqueda(e.target.value)}
          placeholder="Buscar por proveedor, glosa o N° de documento…"
          aria-label="Buscar"
          className={css.busqueda}
        />

        <label
          className={clases(css.filtroFuturo, vencidos > 0 && css.filtroVencidos)}
          title="Compromisos y cobranzas con fecha pasada que todavía no ocurren"
        >
          <input
            type="checkbox"
            checked={soloVencidos}
            onChange={(e) => setSoloVencidos(e.target.checked)}
          />
          Solo vencidos
          {vencidos > 0 && <span className={css.conteoVencidos}>{vencidos}</span>}
        </label>

        <label className={css.filtroFuturo} title="Oculta el histórico ya conciliado, pero deja lo que sigue pendiente aunque tenga fecha pasada">
          <input
            type="checkbox"
            checked={soloPendiente}
            onChange={(e) => setSoloPendiente(e.target.checked)}
          />
          Solo pendiente y futuro
        </label>

        <label className={css.tasa}>
          IVA
          <input
            type="number"
            step="0.01"
            value={tasas.iva * 100}
            aria-label="Tasa de IVA"
            onChange={(e) =>
              setTasas({ ...tasas, iva: (Number(e.target.value) || 0) / 100 })
            }
            className={css.tasaInput}
          />
          %
        </label>

        <label className={css.tasa}>
          BHE
          <input
            type="number"
            step="0.01"
            value={tasas.bhe * 100}
            aria-label="Tasa de retención de honorarios"
            onChange={(e) =>
              setTasas({ ...tasas, bhe: (Number(e.target.value) || 0) / 100 })
            }
            className={css.tasaInput}
          />
          %
        </label>

        {/* Un perfil de solo lectura no registra: el alta terminaría en el
            cartel de "no se pudo guardar", porque la base la rechaza (0022). */}
        {puedeEditar && (
          <button
            type="button"
            onClick={() => setNuevo(!nuevo)}
            className={clases(css.botonNuevo, nuevo && css.botonNuevoActivo)}
          >
            {nuevo ? "Cancelar" : "+ Nuevo"}
          </button>
        )}
      </div>

      {porMover && (
        <ConfirmarMovida
          movimiento={porMover.m}
          destino={cuentasBanco.find((c) => c.id === porMover.cuenta_id)!}
          origen={cuentas.find((c) => c.id === porMover.m.cuenta_id) ?? null}
          nombreEmpresa={(id) => catalogo.empresaDe(id).nombre}
          confirmar={() => {
            cambiarCuenta(porMover.m.id, porMover.cuenta_id);
            setPorMover(null);
          }}
          cancelar={() => setPorMover(null)}
        />
      )}

      {nuevo && (
        <FormaNuevo
          cerrar={(idCreado) => {
            setNuevo(false);
            // Queda abierto: ahí se le agregan las líneas si el pago junta varias
            // facturas, con el editor de splits que ya existe en vez de uno nuevo
            // duplicado en el formulario.
            if (idCreado) setAbiertos((p) => [...p, idCreado]);
          }}
        />
      )}

      {/* Mientras carga no se dice "no hay movimientos": sería afirmar justo lo
          contrario de lo que pasa, y con el mismo aspecto que el caso real. */}
      {cargando ? (
        <TablaFantasma filas={10} />
      ) : lista.length === 0 ? (
        <Vacio>
          No hay movimientos que coincidan.
          {soloPendiente && " Prueba desactivando «Solo pendiente y futuro»."}
        </Vacio>
      ) : (
        <div className={tabla.envoltorio}>
          <BarraSeleccion items={seleccionados} seleccion={seleccion} />
          <table className={tabla.tabla} style={{ minWidth: 960 }}>
            <thead>
              <tr>
                {COLUMNAS.map((col) => (
                  <th
                    key={col.titulo || "acciones"}
                    className={clases(tabla.th, col.num && tabla.thNum)}
                    aria-sort={
                      col.orden && orden.columna === col.orden
                        ? orden.sentido === "asc"
                          ? "ascending"
                          : "descending"
                        : undefined
                    }
                  >
                    {col.titulo === "" && col.orden === null && COLUMNAS[0] === col ? (
                      <input
                        type="checkbox"
                        checked={seleccion.todoSeleccionado}
                        onChange={seleccion.alternarTodo}
                        aria-label="Seleccionar todo lo que se ve"
                        title="Seleccionar todo lo que se ve"
                        className={cssSel.casilla}
                      />
                    ) : col.orden ? (
                      <button
                        type="button"
                        onClick={() => setOrden(alternarOrden(orden, col.orden!))}
                        title={`Ordenar por ${col.titulo.toLowerCase()}`}
                        className={clases(
                          css.encabezadoOrden,
                          orden.columna === col.orden && css.encabezadoOrdenActivo
                        )}
                      >
                        {col.titulo}
                        <span className={css.flechaOrden}>
                          {orden.columna === col.orden
                            ? orden.sentido === "asc"
                              ? "▲"
                              : "▼"
                            : "↕"}
                        </span>
                      </button>
                    ) : (
                      col.titulo
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {lista.map((m, i) => {
                const anterior = lista[i - 1];
                // La marca de FUTURO solo dice algo si la lista va por fecha hacia
                // adelante. Ordenada por monto o por proveedor caería en un lugar
                // arbitrario y afirmaría algo falso sobre lo que viene después.
                const cruzaHoy =
                  orden.columna === "fecha" &&
                  orden.sentido === "asc" &&
                  anterior !== undefined &&
                  anterior.fecha < HOY &&
                  m.fecha >= HOY;
                const abierto = abiertos.includes(m.id);
                const dif = descuadre(m);
                const paso = pasoDe(m, cuentas);
                const vencido = estaVencido(m, HOY);
                const esSplit = m.lineas.length > 1;
                const valor = enCLP(m, tc);
                const imputada = empresaImputada(m);

                return (
                  <Fragment key={m.id}>
                    {cruzaHoy && (
                      <tr className={css.separadorFuturo}>
                        <td colSpan={COLUMNAS.length}>
                          <div className={css.lineaFuturo}>
                            <span className={css.etiquetaFuturo}>FUTURO</span>
                          </div>
                        </td>
                      </tr>
                    )}

                    <tr
                      // Marca estable para distinguir la fila del movimiento del
                      // editor de splits y del separador de FUTURO, que también son
                      // <tr>. Los tests colgaban de "el primer td empieza con fecha",
                      // que se rompió al agregar la columna de selección.
                      data-fila="movimiento"
                      onContextMenu={(e) => {
                        // Sobre un campo no: ahí el menú del navegador es el que
                        // sirve —copiar, pegar, corregir— y quitárselo a alguien
                        // que está escribiendo una glosa sería peor que no tener
                        // menú.
                        if ((e.target as HTMLElement).closest("input, select, textarea")) return;
                        e.preventDefault();
                        setMenu({ punto: { x: e.clientX, y: e.clientY }, movimiento: m });
                      }}
                      className={clases(
                        "fila",
                        vencido && css.filaVencida,
                        seleccion.tiene(m.id) && cssSel.filaSeleccionada
                      )}
                    >
                      <td className={clases(tabla.td, css.celdaCasilla)}>
                        <CasillaFila
                          id={m.id}
                          indice={i}
                          seleccion={seleccion}
                          etiqueta={`Seleccionar ${m.contraparte ?? "movimiento"} del ${fechaCorta(m.fecha)}`}
                        />
                      </td>
                      <td className={clases(tabla.td, css.fecha)}>
                        {fechaCorta(m.fecha)}
                        {/* Los días de atraso van al lado de la fecha y no en una
                            columna aparte: lo que importa no es el dato sino que
                            la fila entera se lea distinta al recorrerla. */}
                        {vencido && (
                          <span
                            className={css.atraso}
                            title={`Comprometido hace ${diasDeAtraso(m.fecha, HOY)} días y todavía sin ocurrir`}
                          >
                            +{diasDeAtraso(m.fecha, HOY)}d
                          </span>
                        )}
                      </td>

                      {/* En una cuenta del banco se elige la CUENTA: ella determina
                          empresa y moneda, y cambiarla mueve la plata de una cuenta a
                          otra — por eso se confirma.

                          En una auxiliar —facturas por cobrar, proyecciones— se elige
                          la EMPRESA y el movimiento se queda donde está: esas cuentas
                          son de las cuatro a la vez (§2). Antes se listaban solo las
                          del banco, así que el selector mostraba la primera en vez del
                          valor real, y elegir cualquiera se llevaba el movimiento
                          fuera de la cartera. */}
                      <td className={tabla.td}>
                        {enCuentaDeBanco(m) ? (
                          <>
                            <select
                              value={m.cuenta_id ?? ""}
                              aria-label="Cuenta"
                              onChange={(e) => setPorMover({ m, cuenta_id: e.target.value })}
                              className={css.selectEmpresa}
                            >
                              {cuentasBanco.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {catalogo.empresaDe(c.empresa_id).nombre} · {c.moneda}
                                </option>
                              ))}
                            </select>
                            {imputada !== null && (
                              <span
                                className={css.imputada}
                                title={`Gasto de ${imputada.nombre}, pagado desde esta cuenta`}
                              >
                                {imputada.corto}
                              </span>
                            )}
                          </>
                        ) : (
                          <select
                            value={m.empresa_id ?? ""}
                            aria-label="Empresa"
                            onChange={(e) => cambiarEmpresa(m.id, e.target.value)}
                            className={css.selectEmpresa}
                          >
                            {m.empresa_id === null && <option value="">— sin empresa —</option>}
                            {empresas.map((e) => (
                              <option key={e.id} value={e.id}>
                                {e.nombre}
                              </option>
                            ))}
                          </select>
                        )}
                      </td>

                      <td className={clases(tabla.td, css.contraparte)}>{m.contraparte}</td>
                      <td className={clases(tabla.td, css.glosa)} title={m.glosa ?? ""}>
                        {m.documento && <span className={css.documento}>{m.documento}</span>}
                        {/* Al lado del número de documento, no en una columna propia:
                            solo lo llevan los cobros de proyectos y una columna de
                            guiones se comería el ancho de la glosa en 10.530 filas. */}
                        {m.hito !== null && (
                          <span
                            className={css.hito}
                            title="Cuota del plan de pagos pactado con el cliente"
                          >
                            hito {m.hito}
                          </span>
                        )}
                        {m.glosa}
                      </td>

                      <td className={tabla.td}>
                        {esSplit ? (
                          <button
                            type="button"
                            onClick={() => alternar(m.id)}
                            aria-expanded={abierto}
                            className={css.botonSplit}
                          >
                            {abierto ? "▾" : "▸"} Split · {m.lineas.length} líneas
                            {dif !== 0 && <span className={css.alerta}>⚠</span>}
                          </button>
                        ) : (
                          <>
                            <SelectorCategoria
                              valor={m.lineas[0]?.categoria_id ?? null}
                              onChange={(id) =>
                                m.lineas.length
                                  ? editarLinea(m.id, 0, "categoria_id", id)
                                  : editarMovimiento(m.id, "lineas", [
                                      { categoria_id: id, subcategoria_id: null, doc_tipo: null, monto: m.monto, glosa: null },
                                    ])
                              }
                            />
                            <button
                              type="button"
                              title="Repartir en varias líneas"
                              onClick={() => {
                                if (!abierto) alternar(m.id);
                                agregarLinea(m.id);
                              }}
                              className={css.botonAmpliar}
                            >
                              ⊞
                            </button>
                          </>
                        )}
                      </td>

                      <td
                        className={clases(tabla.td, css.monto)}
                        style={{ color: valor < 0 ? "var(--brick)" : "var(--teal)" }}
                      >
                        {/* En dólares manda el dólar: es lo que dice la cartola, y es
                            contra la cartola que se cuadra. La conversión va debajo y
                            en chico, como referencia — el TC no es del movimiento
                            (§4.5), así que el peso de acá es orientativo. */}
                        {m.moneda === "USD" ? (
                          <>
                            US${usd(m.monto)}
                            <div className={css.montoConvertido}>
                              ${clp(valor)} @{m.tipo_cambio ?? tc}
                            </div>
                          </>
                        ) : (
                          clp(valor)
                        )}
                      </td>

                      {saldos && (
                        <td className={clases(tabla.td, css.monto, css.saldo)}>
                          {/* Un proyectado no mueve el saldo: se muestra el vigente
                              hasta ese punto, atenuado, para que se lea como "acá
                              todavía no pasa nada" y no como un saldo nuevo. */}
                          <span className={m.estado === "proyectado" ? css.saldoQuieto : undefined}>
                            {montoEn(saldos.get(m.id) ?? 0, cuentaAbierta?.moneda ?? "CLP")}
                          </span>
                        </td>
                      )}

                      {conEstado && (
                        <td className={tabla.td}>
                        {/* La acción depende de dónde esté el movimiento: un
                            proyecto aprobado se factura, una factura se cobra y un
                            egreso proyectado se marca pagado. Ver lib/cobranza.ts. */}
                        {paso.accion === "ninguna" ? (
                          paso.motivo ? (
                            <span className={css.sinAccion} title={paso.motivo}>
                              {paso.motivo}
                            </span>
                          ) : conPastilla ? (
                            <Pill estado={m.estado} />
                          ) : null
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              if (paso.accion === "pagar") return pagar(m.id);
                              // Facturar abre el editor: hay que revisar número,
                              // fecha y monto antes de emitir. Se confirma ahí.
                              if (paso.accion === "facturar") {
                                if (!abierto) alternar(m.id);
                                return;
                              }
                              avanzarCobranza(m.id);
                            }}
                            title={
                              paso.accion === "facturar"
                                ? "Abre el movimiento para completar el número, la fecha y el monto"
                                : paso.titulo
                            }
                            className={css.botonPagar}
                          >
                            {paso.etiqueta}
                          </button>
                        )}
                        </td>
                      )}

                      <td className={tabla.td}>
                        {/* Con la flecha sola no se leía como un control: la misma
                            forma que el chip de split, que ya se entiende que
                            despliega. La palabra cuesta ancho y lo vale — es la
                            puerta a todo lo que no cabe en la fila. */}
                        <button
                          type="button"
                          onClick={() => alternar(m.id)}
                          aria-expanded={abierto}
                          title={abierto ? "Cerrar el detalle" : "Abrir el detalle"}
                          className={clases(css.botonEditar, abierto && css.botonEditarAbierto)}
                        >
                          <span className={css.flechaEditar}>▸</span>
                          {abierto ? "Cerrar" : "Detalle"}
                        </button>
                      </td>
                    </tr>

                    {abierto && (
                      <tr className={css.filaEditor}>
                        <td colSpan={COLUMNAS.length}>
                          <EditorMovimiento movimiento={m} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {menu && (
        <MenuContextual
          punto={menu.punto}
          etiqueta={`Acciones de ${menu.movimiento.contraparte ?? "el movimiento"}`}
          cerrar={() => setMenu(null)}
          // Un perfil de solo lectura abre el detalle y nada más: duplicar y
          // borrar escriben, y la base los rechazaría (0022).
          opciones={[
            {
              etiqueta: abiertos.includes(menu.movimiento.id) ? "Cerrar el detalle" : "Abrir el detalle",
              onClick: () => {
                alternar(menu.movimiento.id);
                setMenu(null);
              },
            },
            ...(puedeEditar
              ? [
                  {
                    etiqueta: "Duplicar movimiento",
                    titulo:
                      "Copia todo menos el Nº de documento y el hito, y abre el detalle para completarlos",
                    onClick: () => {
                      abrir(duplicarMovimiento(menu.movimiento));
                      setMenu(null);
                    },
                  },
                  {
                    etiqueta: "Borrar movimiento",
                    peligrosa: true,
                    onClick: () => {
                      setBorrando(menu.movimiento);
                      setMenu(null);
                    },
                  },
                ]
              : []),
          ]}
        />
      )}

      {borrando && (
        <ConfirmarBorrado
          movimiento={borrando}
          confirmar={() => {
            borrarMovimiento(borrando.id);
            setBorrando(null);
          }}
          cancelar={() => setBorrando(null)}
        />
      )}

      <Nota>
        Los impuestos van en su propia línea del split y viajan a{" "}
        <strong>4 IMPUESTOS</strong>, sumando o restando en el flujo hasta dar el monto
        exacto que salió del banco. Los helpers calculan, pero el monto de cada línea
        queda editable: si la factura dice otra cosa, <strong>manda la factura</strong>.
        Un movimiento pasa de <em>proyectado</em> a <em>pagado</em> cuando sale del banco,
        y ahí recién afecta el saldo.
      </Nota>
    </>
  );
}
