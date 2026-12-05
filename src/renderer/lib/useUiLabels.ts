import { useI18n } from '../i18n';
export function useUiLabels() {
  const { t } = useI18n();
  return {
    selectPlaceholder: t('app.selectPlaceholder'),
    selectEmpty: t('app.selectEmpty'),
    retry: t('app.retry'),
    copyDetails: t('app.copyDetails'),
    copied: t('app.copied'),
    imageViewer: {
      close: t('app.imageViewer.close'),
      previous: t('app.imageViewer.previous'),
      next: t('app.imageViewer.next'),
      zoomIn: t('app.imageViewer.zoomIn'),
      zoomOut: t('app.imageViewer.zoomOut'),
      reset: t('app.imageViewer.reset'),
      openOriginal: t('app.imageViewer.openOriginal'),
      position: (current: number, total: number) => t('app.imageViewer.position', { current, total }),
    },
    imageCompare: {
      slider: t('app.imageCompare.slider'),
      sideBySide: t('app.imageCompare.sideBySide'),
      diff: t('app.imageCompare.diff'),
      restored: t('app.imageCompare.restored'),
      mode: t('app.imageCompare.mode'),
      divider: t('app.imageCompare.divider'),
      sizeMismatch: t('app.imageCompare.sizeMismatch'),
      open: (title: string) => t('app.imageCompare.open', { title }),
    },
    chart: {
      showData: t('app.chart.showData'),
      hideData: t('app.chart.hideData'),
      series: t('app.chart.series'),
      sample: (index: number) => t('app.chart.sample', { index }),
      start: t('app.chart.start'),
      end: t('app.chart.end'),
    },
  };
}
