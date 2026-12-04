/**
 * Generates the sample PDFs in fixtures/documents.
 *
 * These fixtures are recreations of the four documents described in the brief.
 * The application itself never imports this script: it reads fixtures/documents.json
 * and the PDFs, so the official fixtures can replace these files byte-for-byte
 * without any code changes.
 */
import PDFDocument from "pdfkit";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "fixtures", "documents");
fs.mkdirSync(outDir, { recursive: true });

const PAGE = { size: "LETTER", margin: 58 };

function makePdf(file, draw) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ ...PAGE, bufferPages: true });
    const stream = fs.createWriteStream(path.join(outDir, file));
    doc.pipe(stream);
    draw(doc);
    doc.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}

function rule(doc, y, color = "#c9c4ba") {
  doc
    .save()
    .strokeColor(color)
    .lineWidth(0.8)
    .moveTo(PAGE.margin, y)
    .lineTo(doc.page.width - PAGE.margin, y)
    .stroke()
    .restore();
}

function footer(doc, label) {
  const y = doc.page.height - 48;
  rule(doc, y - 10, "#e2ded5");
  doc
    .font("Helvetica")
    .fontSize(7.5)
    .fillColor("#8b857a")
    .text(label, PAGE.margin, y, { width: doc.page.width - PAGE.margin * 2, align: "center" });
}

function invoice(file, { invoiceNumber, invoiceDate, dueDate, poNumber, storageQty, storageAmount, total }) {
  return makePdf(file, (doc) => {
    const left = PAGE.margin;
    const right = doc.page.width - PAGE.margin;

    doc.font("Helvetica-Bold").fontSize(18).fillColor("#1b1a17").text("NORTHWIND CLOUD SOLUTIONS LTD.", left, 54);
    doc
      .font("Helvetica")
      .fontSize(8.5)
      .fillColor("#6d675d")
      .text("4 Harbour Exchange Square, London E14 9GE, United Kingdom", left, 78);
    doc.text("VAT No. GB 482 9917 03  ·  billing@northwindcloud.example", left, 91);

    doc.font("Helvetica-Bold").fontSize(26).fillColor("#1b1a17").text("INVOICE", left, 136);
    doc.font("Helvetica").fontSize(8.5).fillColor("#6d675d").text("Original invoice", left, 166);

    // Metadata block, top right.
    const metaX = 356;
    const meta = [
      ["Invoice Number:", invoiceNumber],
      ["Invoice Date:", invoiceDate],
      ["Due Date:", dueDate],
      ["Purchase Order:", poNumber],
      ["Payment Terms:", "Net 30"],
      ["Currency:", "USD"],
    ];
    meta.forEach(([label, value], i) => {
      const y = 138 + i * 15;
      doc.font("Helvetica").fontSize(8.5).fillColor("#6d675d").text(label, metaX, y, { width: 92 });
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#1b1a17").text(value, metaX + 96, y, { width: 104, align: "right" });
    });

    rule(doc, 240);

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#8b857a").text("BILL TO", left, 258);
    doc.font("Helvetica-Bold").fontSize(10.5).fillColor("#1b1a17").text("Meridian Analytics LLC", left, 274);
    doc
      .font("Helvetica")
      .fontSize(9)
      .fillColor("#4b463e")
      .text("1201 Market Street, Suite 900\nPhiladelphia, PA 19107\nUnited States\nAttn: Accounts Payable", left, 289, { lineGap: 2 });

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#8b857a").text("FROM", 356, 258);
    doc.font("Helvetica-Bold").fontSize(10.5).fillColor("#1b1a17").text("Northwind Cloud Solutions Ltd.", 356, 274);
    doc
      .font("Helvetica")
      .fontSize(9)
      .fillColor("#4b463e")
      .text("Accounts Receivable\n4 Harbour Exchange Square\nLondon E14 9GE\nUnited Kingdom", 356, 289, { lineGap: 2 });

    // Line item table.
    const tableY = 380;
    doc.rect(left, tableY, right - left, 24).fill("#f1eee8");
    doc.font("Helvetica-Bold").fontSize(8).fillColor("#4b463e");
    doc.text("DESCRIPTION", left + 10, tableY + 8);
    doc.text("QTY", 356, tableY + 8, { width: 36, align: "right" });
    doc.text("UNIT PRICE", 400, tableY + 8, { width: 66, align: "right" });
    doc.text("AMOUNT", 474, tableY + 8, { width: 66, align: "right" });

    const rows = [
      ["Managed Kubernetes — March 2026", "1", "$4,800.00", "$4,800.00"],
      ["Object Storage", String(storageQty), "$120.00", storageAmount],
      ["Observability add-on", "1", "$1,600.00", "$1,600.00"],
      ["Support & success plan", "1", "$1,280.00", "$1,280.00"],
    ];
    let y = tableY + 38;
    rows.forEach(([desc, qty, unit, amount], index) => {
      doc.font("Helvetica").fontSize(9).fillColor("#1b1a17").text(desc, left + 10, y, { width: 280 });
      doc.text(qty, 356, y, { width: 36, align: "right" });
      doc.text(unit, 400, y, { width: 66, align: "right" });
      doc.text(amount, 474, y, { width: 66, align: "right" });
      if (index === 1) {
        doc.fontSize(7.5).fillColor("#8b857a").text(`${storageQty} TB minimum commitment`, left + 10, y + 13);
      }
      y += 30;
    });

    rule(doc, y + 4, "#e2ded5");

    const totalsX = 356;
    doc.font("Helvetica").fontSize(9).fillColor("#4b463e");
    doc.text("Subtotal", totalsX, y + 16, { width: 90 });
    doc.text(total, 474, y + 16, { width: 66, align: "right" });
    doc.text("Tax (reverse charge, 0%)", totalsX, y + 32, { width: 130 });
    doc.text("$0.00", 474, y + 32, { width: 66, align: "right" });
    doc.font("Helvetica-Bold").fontSize(12).fillColor("#1b1a17");
    doc.text("TOTAL DUE", totalsX, y + 54, { width: 90 });
    doc.text(`${total} USD`, 452, y + 54, { width: 88, align: "right" });

    doc.font("Helvetica").fontSize(8.5).fillColor("#4b463e").text("Payment instructions", left, y + 50);
    doc
      .fontSize(8)
      .fillColor("#6d675d")
      .text(
        "Pay by bank transfer to Northwind Cloud Solutions Ltd.\nIBAN GB29 NWBK 6016 1331 9268 19  ·  Reference: " + invoiceNumber + "\nPlease quote the invoice number with your remittance.",
        left,
        y + 66,
        { width: 240, lineGap: 3 }
      );

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#6d675d").text("NOTES", left, y + 120);
    doc
      .font("Helvetica")
      .fontSize(8)
      .fillColor("#6d675d")
      .text(
        "Services are supplied under the Northwind Cloud Master Services Agreement dated 12 January 2025. Late payments accrue interest at 1.5% per month.",
        left,
        y + 134,
        { width: right - left, lineGap: 3 }
      );

    footer(doc, invoiceNumber + "  ·  Northwind Cloud Solutions Ltd.  ·  Page 1 of 1");
  });
}

function lease() {
  return makePdf("lease-excerpt-001.pdf", (doc) => {
    const left = PAGE.margin;
    const right = doc.page.width - PAGE.margin;

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#8b857a").text("EXHIBIT 10.4 — EXCERPT", left, 50);
    doc.font("Helvetica-Bold").fontSize(17).fillColor("#1b1a17").text("COMMERCIAL LEASE AGREEMENT", left, 70);
    doc.font("Helvetica").fontSize(9).fillColor("#6d675d").text("401 North Wabash Avenue, Chicago, Illinois 60611", left, 96);

    rule(doc, 120);

    const paragraph = (title, body, y) => {
      doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#1b1a17").text(title, left, y);
      doc.font("Helvetica").fontSize(9.5).fillColor("#33302a").text(body, left, y + 16, {
        width: right - left,
        lineGap: 4,
        align: "justify",
      });
    };

    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        'This Commercial Lease Agreement (this "Lease") is entered into as of 1 February 2026, by and between Harbor Point Properties LLC, an Illinois limited liability company ("Landlord"), and Lumen Field Analytics Inc., a Delaware corporation ("Tenant").',
        left,
        140,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    paragraph(
      "1. PREMISES",
      'Landlord leases to Tenant approximately 8,450 rentable square feet located on the twenty-first floor of the building at 401 North Wabash Avenue, Chicago, Illinois 60611 (the "Premises"), together with the non-exclusive use of the common areas. The Premises are leased on an "as-is, where-is" basis.',
      200
    );

    paragraph(
      "2. TERM",
      'The term of this Lease commences on 1 April 2026 (the "Commencement Date") and expires on 31 March 2031 (the "Expiration Date"), unless sooner terminated as provided herein. The initial term is sixty (60) months.',
      284
    );

    paragraph(
      "3. BASE RENT",
      "Tenant shall pay base rent of $28,500 per month for the first twelve (12) months of the term. On each anniversary of the Commencement Date, base rent shall increase by three and one-half percent (3.5%). Rent is payable in advance on the first day of each calendar month.",
      368
    );

    paragraph(
      "4. SECURITY DEPOSIT",
      "Tenant shall deposit $57,000 with Landlord upon execution of this Lease as security for the faithful performance of Tenant's obligations. Landlord shall hold the security deposit in a separate interest-bearing account and return the balance within thirty (30) days after the end of the term.",
      468
    );

    paragraph(
      "5. RENEWAL OPTION",
      'Tenant shall have one (1) option to renew this Lease for an additional term of five (5) years, exercisable by delivering written notice to Landlord not less than nine (9) months prior to the Expiration Date. Renewal rent shall be the then-prevailing market rate for comparable space in Chicago, subject to a floor of the base rent payable in the final year of the initial term.',
      578
    );

    doc.addPage();

    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#1b1a17").text("6. USE AND OPERATIONS", left, 58);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "The Premises shall be used solely for general office, research, and software development purposes. Tenant shall comply with all applicable laws and shall not create a nuisance. Tenant may install customary office equipment and a redundant telecommunications connection at its own cost.",
        left,
        74,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#1b1a17").text("7. ASSIGNMENT AND SUBLETTING", left, 142);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "Tenant may not assign this Lease or sublet all or any portion of the Premises without Landlord's prior written consent, which consent shall not be unreasonably withheld, conditioned, or delayed. Any permitted assignment shall not release Tenant from its obligations under this Lease.",
        left,
        158,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#1b1a17").text("8. GOVERNING LAW", left, 232);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "This Lease shall be governed by and construed in accordance with the laws of the State of Illinois, without regard to its conflict-of-laws principles. Venue for any dispute shall lie exclusively in the state or federal courts located in Cook County, Illinois.",
        left,
        248,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#1b1a17").text("9. NOTICES", left, 322);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "Notices to Landlord shall be delivered to Harbor Point Properties LLC, 200 West Madison Street, Suite 3100, Chicago, Illinois 60606, with a copy to legal@harborpoint.example. Notices to Tenant shall be delivered to Lumen Field Analytics Inc. at the Premises.",
        left,
        338,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#1b1a17").text("10. BROKER", left, 412);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "Landlord and Tenant each represent that they have dealt with no broker in connection with this Lease other than Wabash Commercial Advisors LLC, whose commission shall be paid by Landlord pursuant to a separate agreement.",
        left,
        428,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    rule(doc, 500);
    doc.font("Helvetica-Oblique").fontSize(8).fillColor("#8b857a").text("This excerpt omits exhibits, guaranties, and rules and regulations. Capitalized terms not defined here have the meanings given in the full Lease.", left, 514, {
      width: right - left,
      lineGap: 3,
    });

    footer(doc, "Commercial Lease Agreement — Excerpt  ·  Page 2 of 2");
  });
}

function marketReport() {
  return makePdf("market-report-excerpt-001.pdf", (doc) => {
    const left = PAGE.margin;
    const right = doc.page.width - PAGE.margin;

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#8b857a").text("MERIDIAN RESEARCH GROUP  ·  INDUSTRY INTELLIGENCE", left, 50);
    doc.font("Helvetica-Bold").fontSize(20).fillColor("#1b1a17").text("Cloud Infrastructure Market Report", left, 72, { width: right - left });
    doc.font("Helvetica").fontSize(12).fillColor("#6d675d").text("Q1 2026 excerpt — published 18 March 2026", left, 104);

    rule(doc, 132);

    const metaY = 148;
    const meta = [
      ["Publisher", "Meridian Research Group"],
      ["Publication date", "18 March 2026"],
      ["Reporting period", "Q1 2026 (January–March)"],
      ["Coverage", "Worldwide cloud infrastructure services"],
    ];
    meta.forEach(([label, value], i) => {
      const y = metaY + i * 16;
      doc.font("Helvetica").fontSize(8.5).fillColor("#8b857a").text(label, left, y, { width: 100 });
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#33302a").text(value, left + 108, y);
    });

    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1b1a17").text("Market size and growth", left, 230);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "Worldwide spending on cloud infrastructure services reached $94.8 billion in the first quarter of 2026, an increase of 21.4% year over year. The market added $16.7 billion in quarterly spend compared with Q1 2025, the largest absolute increase recorded in any first quarter.",
        left,
        250,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#1b1a17").text("AI infrastructure is the fastest-growing segment", left, 320);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "AI infrastructure services were the fastest-growing segment, expanding 48.2% year over year as enterprises moved inference workloads into managed GPU capacity. AI infrastructure now accounts for 19.6% of total cloud infrastructure spend, up from 15.1% a year earlier.",
        left,
        336,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1b1a17").text("Vendor landscape", left, 408);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "Amazon Web Services remained the largest vendor with a 29.6% share of worldwide cloud infrastructure revenue. Microsoft Azure held 24.1%, and Google Cloud held 12.3%. The three hyperscalers together accounted for 66.0% of the market; the remainder was split among regional providers and specialized AI clouds.",
        left,
        428,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1b1a17").text("Forecast", left, 508);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "Meridian forecasts a five-year compound annual growth rate (CAGR) of 18.7% for the cloud infrastructure market through 2031, implying annual spend of approximately $218 billion by the end of the forecast period. The forecast assumes continued AI capacity build-out and stable enterprise IT budgets.",
        left,
        528,
        { width: right - left, lineGap: 4, align: "justify" }
      );

    doc.addPage();
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1b1a17").text("Methodology and definitions", left, 58);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor("#33302a")
      .text(
        "Estimates are based on publicly reported revenue, infrastructure spending data collected from 1,200 enterprise buyers, and Meridian's proprietary bottom-up model of committed cloud capacity. Figures are in constant 2026 US dollars and exclude hardware, colocation, and professional services.",
        left,
        78,
        { width: right - left, lineGap: 5, align: "justify" }
      );

    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#1b1a17").text("About Meridian Research Group", left, 170);
    doc
      .font("Helvetica")
      .fontSize(9)
      .fillColor("#4b463e")
      .text(
        "Meridian Research Group is an independent technology research firm covering cloud, data infrastructure, and enterprise software. This excerpt is licensed for internal evaluation and may not be redistributed.",
        left,
        186,
        { width: right - left, lineGap: 4 }
      );

    rule(doc, 250);
    doc.font("Helvetica-Oblique").fontSize(8).fillColor("#8b857a").text("© 2026 Meridian Research Group. All rights reserved. Excerpt prepared for client distribution.", left, 264, {
      width: right - left,
    });

    footer(doc, "Cloud Infrastructure Market Report — Q1 2026  ·  Page 2 of 2");
  });
}

await invoice("invoice-001.pdf", {
  invoiceNumber: "INV-2041",
  invoiceDate: "14 March 2026",
  dueDate: "13 April 2026",
  poNumber: "PO-7781",
  storageQty: "40",
  storageAmount: "$4,800.00",
  total: "$12,480.00",
});

await invoice("invoice-001.v2.pdf", {
  invoiceNumber: "INV-2041",
  invoiceDate: "14 March 2026",
  dueDate: "13 April 2026",
  poNumber: "PO-7794",
  storageQty: "60",
  storageAmount: "$7,200.00",
  total: "$14,880.00",
});

await lease();
await marketReport();

console.log("Wrote fixtures to", outDir);
