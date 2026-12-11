// Step 2 (Electron main): render HTML -> printToPDF (produces a real text-layer PDF)
import { app, BrowserWindow } from "electron";
import { writeFileSync } from "node:fs";

const [htmlPath, pdfPath, heightIn] = process.argv.slice(2);
const pageSize =
  heightIn !== undefined
    ? { width: 8.5 * 25400, height: Number(heightIn) * 25400 } // microns
    : "Letter";

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 1200 });
  await win.loadFile(htmlPath);
  const pdf = await win.webContents.printToPDF({ printBackground: true, pageSize });
  writeFileSync(pdfPath, pdf);
  console.log(`wrote ${pdfPath} (${pdf.length} bytes)`);
  app.exit(0);
});
