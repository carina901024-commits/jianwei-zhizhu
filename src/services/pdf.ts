// ===== 独立模式 PDF 生成：html2canvas 渲染卷面 → jsPDF 分页输出 =====
// 用于 iOS 主屏幕独立模式（不支持 window.print()）：
// 生成真实 PDF 文件后交给系统分享面板（存储到文件 / 打印 / 拷贝）

/** 把卷面 DOM 渲染为 A4 分页 PDF（宽度 210mm，内容自动分页） */
export async function generatePaperPdf(sheetEl: HTMLElement, title: string): Promise<Blob> {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
    import('html2canvas'),
    import('jspdf'),
  ])

  // scale 2 ≈ 190 DPI（A4 210mm），题目文字与图形保持清晰
  const canvas = await html2canvas(sheetEl, {
    scale: 2,
    backgroundColor: '#ffffff',
    useCORS: true,
    logging: false,
  })

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
  const pageW = 210
  const pageH = 297
  const margin = 6
  const imgW = pageW - margin * 2
  const imgH = (canvas.height * imgW) / canvas.width

  const img = canvas.toDataURL('image/jpeg', 0.92)
  let heightLeft = imgH
  let offset = 0

  pdf.addImage(img, 'JPEG', margin, margin, imgW, imgH)
  heightLeft -= pageH - margin * 2

  while (heightLeft > 0) {
    offset -= pageH
    pdf.addPage()
    pdf.addImage(img, 'JPEG', margin, margin + offset, imgW, imgH)
    heightLeft -= pageH - margin * 2
  }

  void title
  return pdf.output('blob')
}
