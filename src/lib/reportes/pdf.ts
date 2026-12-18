/**
 * Módulo 13 — Reportes · Generador de PDF.
 * -----------------------------------------------------------------------------
 * `buildReportePdf(data)` renderiza el reporte en PDF (A4, márgenes de 50 pt)
 * con `pdf-lib` y las fuentes estándar `Helvetica`/`Helvetica-Bold` (WinAnsi,
 * que cubre acentos/ñ del español).
 *
 * Contenido (deliberadamente SIN el detalle de 5,000 llamadas: eso es para el
 * CSV):
 *   - Logo corporativo (arriba a la derecha) en TODAS las páginas.
 *   - Título "Reporte Senior-IA" + etiqueta del periodo + metadatos.
 *   - Sección "Resumen general" (tabla de 2 columnas).
 *   - Sección "Detalle por día" (tabla multi-columna; máximo 366 filas).
 *   - Footer en todas las páginas con la fecha MX de generación y "Página X".
 *
 * Detalles:
 *   - Salto de página automático cuando `y` baja de 70, repitiendo el encabezado
 *     de la tabla en la página nueva.
 *   - Los strings se truncan con "…" si exceden el ancho de su columna; los
 *     caracteres no representables en WinAnsi se sustituyen por "?" para que la
 *     generación nunca falle por datos de la BD.
 *
 * Logo:
 *   - Asset: `src/assets/logo.png` (relativo a la raíz del repo). El deploy de
 *     producción (Docker/Dokploy) corre `next start` desde `/app`, por lo que
 *     `process.cwd()` resuelve la ruta del asset (el stage `web` copia
 *     `src/assets`). Si el archivo no existe, está
 *     corrupto o su formato no es incrustable (PNG/JPEG por magic bytes), el PDF
 *     se genera SIN logo y solo se emite un `console.warn` (nunca se lanza).
 *   - Se lee una vez por proceso (caché de módulo) y se incrusta una vez por
 *     documento; luego se dibuja en cada página. La banda superior queda
 *     reservada para que ningún contenido se solape con el logo.
 *
 * Dependencias: `pdf-lib@^1.17.1`, `src/lib/reportes/csv.ts` (filas del
 * resumen) y `src/lib/reportes/rango.ts` (formateo MX determinista).
 */
import { readFile } from "fs/promises";
import path from "path";
import {
  PDFDocument,
  StandardFonts,
  rgb,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from "pdf-lib";
import { filasResumen } from "@/lib/reportes/csv";
import {
  etiquetaFechaLarga,
  formatearFechaHoraMx,
  ymdFromInstant,
} from "@/lib/reportes/rango";
import type { ReporteData } from "@/types/contracts";

/* A4 en puntos (72 dpi). */
const A4_ANCHO = 595.28;
const A4_ALTO = 841.89;
const MARGEN = 50;
const ANCHO_CONTENIDO = A4_ANCHO - MARGEN * 2;

/** Si al dibujar una fila el cursor baja de aquí, se salta de página. */
const Y_MINIMO = 70;
/** Espacio mínimo para no dejar un título de sección huérfano al pie. */
const ESPACIO_MIN_SECCION = 92;

const TAM_TITULO = 18;
const TAM_ETIQUETA = 11.5;
const TAM_META = 9.5;
const TAM_SECCION = 13;
const TAM_TABLA = 9.5;
const ALTO_FILA = 16;
const PADDING_CELDA = 6;

/* --- Logo corporativo ------------------------------------------------------ */
/** Ruta del asset relativa a la raíz del repo (`next start` corre ahí). */
const LOGO_PARTES_RUTA = ["src", "assets", "logo.png"] as const;
/** Límites de dibujo: el logo es muy horizontal (~2.4:1). */
const LOGO_MAX_ANCHO = 140;
const LOGO_MAX_ALTO = 42;
/** Banda superior reservada: alto máximo del logo + separación con el contenido. */
const BANDA_CABECERA = LOGO_MAX_ALTO + 8;

const FIRMA_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FIRMA_JPEG = Buffer.from([0xff, 0xd8, 0xff]);

interface LogoCrudo {
  bytes: Buffer;
  formato: "png" | "jpeg";
}

/**
 * Caché de módulo: evita releer el asset en cada exportación del proceso.
 * Solo se cachean lecturas exitosas; un fallo se reintenta en la siguiente
 * exportación (p. ej. si el asset se restaura tras un deploy incompleto).
 */
let logoCache: Promise<LogoCrudo | null> | null = null;

interface ColumnaTabla {
  titulo: string;
  ancho: number;
  alineacion: "izquierda" | "derecha";
}

interface Estado {
  doc: PDFDocument;
  page: PDFPage;
  font: PDFFont;
  fontBold: PDFFont;
  y: number;
}

/**
 * Sustituye caracteres no representables en la fuente (p. ej. emojis) por "?",
 * de modo que `drawText`/`widthOfTextAtSize` nunca lancen.
 */
function sanitizar(font: PDFFont, texto: string): string {
  let salida = "";
  for (const ch of texto) {
    try {
      font.encodeText(ch);
      salida += ch;
    } catch {
      salida += "?";
    }
  }
  return salida;
}

/** Trunca con "…" el texto que exceda `maxAncho` a la fuente/tamaño dados. */
function ajustarTexto(
  texto: string,
  font: PDFFont,
  tam: number,
  maxAncho: number,
): string {
  const limpio = sanitizar(font, texto);
  if (font.widthOfTextAtSize(limpio, tam) <= maxAncho) return limpio;
  const puntos = "…";
  let recorte = limpio;
  while (
    recorte.length > 0 &&
    font.widthOfTextAtSize(recorte + puntos, tam) > maxAncho
  ) {
    recorte = recorte.slice(0, -1);
  }
  return recorte.length > 0 ? recorte + puntos : puntos;
}

/** Detecta PNG/JPEG por magic bytes (la extensión no es fuente de verdad). */
function detectarFormatoImagen(bytes: Buffer): "png" | "jpeg" | null {
  if (bytes.length >= FIRMA_PNG.length && bytes.subarray(0, FIRMA_PNG.length).equals(FIRMA_PNG)) {
    return "png";
  }
  if (
    bytes.length >= FIRMA_JPEG.length &&
    bytes.subarray(0, FIRMA_JPEG.length).equals(FIRMA_JPEG)
  ) {
    return "jpeg";
  }
  return null;
}

/** Lee y valida el logo; cualquier fallo degrada a `null` (sin lanzar). */
async function leerLogo(): Promise<LogoCrudo | null> {
  const ruta = path.join(process.cwd(), ...LOGO_PARTES_RUTA);
  try {
    const bytes = await readFile(ruta);
    const formato = detectarFormatoImagen(bytes);
    if (!formato) {
      console.warn(
        `[reportes.pdf] logo sin formato incrustable (PNG/JPEG) en ${ruta}; el PDF se genera sin logo.`,
      );
      return null;
    }
    return { bytes, formato };
  } catch (err) {
    console.warn(
      `[reportes.pdf] no se pudo leer el logo en ${ruta}; el PDF se genera sin logo.`,
      err,
    );
    return null;
  }
}

/** Devuelve el logo cacheado (lectura única por proceso; fallos no cacheados). */
function cargarLogo(): Promise<LogoCrudo | null> {
  if (!logoCache) {
    logoCache = leerLogo().then((logo) => {
      if (!logo) logoCache = null;
      return logo;
    });
  }
  return logoCache;
}

/** Incrusta el logo una sola vez por documento (o `null` si no es posible). */
async function incrustarLogo(doc: PDFDocument): Promise<PDFImage | null> {
  const logo = await cargarLogo();
  if (!logo) return null;
  try {
    return logo.formato === "png"
      ? await doc.embedPng(logo.bytes)
      : await doc.embedJpg(logo.bytes);
  } catch (err) {
    console.warn(
      "[reportes.pdf] el logo no se pudo incrustar (archivo corrupto?); el PDF se genera sin logo.",
      err,
    );
    return null;
  }
}

/** Dibuja el logo arriba a la derecha preservando proporción (sin solapes). */
function dibujarLogo(pagina: PDFPage, logo: PDFImage): void {
  const escala = Math.min(LOGO_MAX_ANCHO / logo.width, LOGO_MAX_ALTO / logo.height);
  const ancho = logo.width * escala;
  const alto = logo.height * escala;
  pagina.drawImage(logo, {
    x: A4_ANCHO - MARGEN - ancho,
    y: A4_ALTO - MARGEN - alto,
    width: ancho,
    height: alto,
  });
}

function nuevaPagina(estado: Estado): void {
  estado.page = estado.doc.addPage([A4_ANCHO, A4_ALTO]);
  // Primera línea de contenido por debajo de la banda reservada del logo.
  estado.y = A4_ALTO - MARGEN - BANDA_CABECERA;
}

function tituloSeccion(estado: Estado, texto: string): void {
  if (estado.y - ESPACIO_MIN_SECCION < Y_MINIMO) nuevaPagina(estado);
  estado.y -= 18;
  estado.page.drawText(
    ajustarTexto(texto, estado.fontBold, TAM_SECCION, ANCHO_CONTENIDO),
    { x: MARGEN, y: estado.y, size: TAM_SECCION, font: estado.fontBold },
  );
  estado.y -= 6;
  estado.page.drawLine({
    start: { x: MARGEN, y: estado.y },
    end: { x: MARGEN + ANCHO_CONTENIDO, y: estado.y },
    thickness: 0.8,
    color: rgb(0.65, 0.65, 0.65),
  });
  estado.y -= 10;
}

function dibujarEncabezadoTabla(estado: Estado, columnas: ColumnaTabla[]): void {
  estado.page.drawRectangle({
    x: MARGEN,
    y: estado.y - ALTO_FILA,
    width: ANCHO_CONTENIDO,
    height: ALTO_FILA,
    color: rgb(0.93, 0.93, 0.93),
  });
  let x = MARGEN;
  for (const col of columnas) {
    const texto = ajustarTexto(
      col.titulo,
      estado.fontBold,
      TAM_TABLA,
      col.ancho - PADDING_CELDA * 2,
    );
    const anchoTexto = estado.fontBold.widthOfTextAtSize(texto, TAM_TABLA);
    const tx =
      col.alineacion === "derecha"
        ? x + col.ancho - PADDING_CELDA - anchoTexto
        : x + PADDING_CELDA;
    estado.page.drawText(texto, {
      x: tx,
      y: estado.y - ALTO_FILA + 5,
      size: TAM_TABLA,
      font: estado.fontBold,
    });
    x += col.ancho;
  }
  estado.y -= ALTO_FILA;
}

function dibujarFilaTabla(
  estado: Estado,
  columnas: ColumnaTabla[],
  valores: string[],
): void {
  if (estado.y - ALTO_FILA < Y_MINIMO) {
    nuevaPagina(estado);
    dibujarEncabezadoTabla(estado, columnas);
  }
  let x = MARGEN;
  for (let i = 0; i < columnas.length; i++) {
    const col = columnas[i];
    const valor = ajustarTexto(
      valores[i] ?? "",
      estado.font,
      TAM_TABLA,
      col.ancho - PADDING_CELDA * 2,
    );
    const anchoTexto = estado.font.widthOfTextAtSize(valor, TAM_TABLA);
    const tx =
      col.alineacion === "derecha"
        ? x + col.ancho - PADDING_CELDA - anchoTexto
        : x + PADDING_CELDA;
    estado.page.drawText(valor, {
      x: tx,
      y: estado.y - ALTO_FILA + 5,
      size: TAM_TABLA,
      font: estado.font,
    });
    x += col.ancho;
  }
  estado.page.drawLine({
    start: { x: MARGEN, y: estado.y - ALTO_FILA },
    end: { x: MARGEN + ANCHO_CONTENIDO, y: estado.y - ALTO_FILA },
    thickness: 0.3,
    color: rgb(0.85, 0.85, 0.85),
  });
  estado.y -= ALTO_FILA;
}

/** Construye el PDF del reporte (Uint8Array listo para enviar como respuesta). */
export async function buildReportePdf(data: ReporteData): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  // Una incrustación por documento; se dibuja después en cada página.
  const logo = await incrustarLogo(doc);

  doc.setTitle("Reporte Senior-IA");
  doc.setSubject(data.rango.etiqueta);
  doc.setCreator("Dashboard Senior-IA");
  doc.setProducer("pdf-lib");

  const estado: Estado = {
    doc,
    page: doc.addPage([A4_ANCHO, A4_ALTO]),
    font,
    fontBold,
    y: A4_ALTO - MARGEN - BANDA_CABECERA,
  };

  // --- Cabecera -------------------------------------------------------------
  estado.page.drawText("Reporte Senior-IA", {
    x: MARGEN,
    y: estado.y - TAM_TITULO,
    size: TAM_TITULO,
    font: fontBold,
  });
  estado.y -= TAM_TITULO + 14;

  estado.page.drawText(
    ajustarTexto(data.rango.etiqueta, fontBold, TAM_ETIQUETA, ANCHO_CONTENIDO),
    { x: MARGEN, y: estado.y, size: TAM_ETIQUETA, font: fontBold },
  );
  estado.y -= 24;

  const metadatos = [
    `Desde: ${data.rango.desde}   Hasta: ${data.rango.hasta}`,
    `Generado por: ${data.rango.generadoPor}`,
    `Generado en: ${formatearFechaHoraMx(data.rango.generadoEn)}`,
  ];
  for (const linea of metadatos) {
    estado.page.drawText(ajustarTexto(linea, font, TAM_META, ANCHO_CONTENIDO), {
      x: MARGEN,
      y: estado.y,
      size: TAM_META,
      font,
    });
    estado.y -= 13;
  }
  estado.y -= 6;

  // --- Resumen general (tabla de 2 columnas) --------------------------------
  tituloSeccion(estado, "Resumen general");

  const columnasResumen: ColumnaTabla[] = [
    { titulo: "Métrica", ancho: 330.28, alineacion: "izquierda" },
    { titulo: "Valor", ancho: 165, alineacion: "derecha" },
  ];
  dibujarEncabezadoTabla(estado, columnasResumen);
  for (const fila of filasResumen(data)) {
    dibujarFilaTabla(estado, columnasResumen, [fila.metrica, fila.valor]);
  }

  // --- Detalle por día (tabla multi-columna) --------------------------------
  estado.y -= 10;
  tituloSeccion(estado, "Detalle por día");
  const columnasDias: ColumnaTabla[] = [
    { titulo: "Fecha", ancho: 120, alineacion: "izquierda" },
    { titulo: "Llamadas", ancho: 90, alineacion: "derecha" },
    { titulo: "Minutos", ancho: 90, alineacion: "derecha" },
    { titulo: "Mensajes", ancho: 95, alineacion: "derecha" },
    { titulo: "Alertas", ancho: 100.28, alineacion: "derecha" },
  ];
  dibujarEncabezadoTabla(estado, columnasDias);
  for (const dia of data.porDia) {
    dibujarFilaTabla(estado, columnasDias, [
      dia.fecha,
      String(dia.llamadas),
      String(dia.minutos),
      String(dia.mensajes),
      String(dia.alertas),
    ]);
  }

  // --- Logo + footer (todas las páginas) ------------------------------------
  const ymdGeneracion = ymdFromInstant(data.rango.generadoEn) ?? data.rango.desde;
  const fechaGeneracion = etiquetaFechaLarga(ymdGeneracion);
  const paginas = doc.getPages();
  paginas.forEach((pagina, indice) => {
    // Misma imagen incrustada; solo cambia la posición de dibujo por página.
    if (logo) dibujarLogo(pagina, logo);
    const izquierda = ajustarTexto(
      `Generado por el dashboard Senior-IA · ${fechaGeneracion}`,
      font,
      8,
      ANCHO_CONTENIDO - 90,
    );
    pagina.drawText(izquierda, {
      x: MARGEN,
      y: 40,
      size: 8,
      font,
      color: rgb(0.4, 0.4, 0.4),
    });
    const derecha = `Página ${indice + 1}`;
    const anchoDerecha = font.widthOfTextAtSize(derecha, 8);
    pagina.drawText(derecha, {
      x: A4_ANCHO - MARGEN - anchoDerecha,
      y: 40,
      size: 8,
      font,
      color: rgb(0.4, 0.4, 0.4),
    });
  });

  return doc.save();
}
