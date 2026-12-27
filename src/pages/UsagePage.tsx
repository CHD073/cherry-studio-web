import { useCallback, useEffect, useState } from 'react'
import { Gauge, RefreshCw } from 'lucide-react'
import { api } from '../api'
import { Button, PageHeader } from '../components/ui'
import { UsageStatsPanel } from './usage/UsageDashboard'

/**
 * Dedicated Usage & Cost Analytics page (extracted from RoutingPage so observability
 * has a clear first-class home under Workbench).
 */
export function UsagePage({ onOpenPricing }: { onOpenPricing: () => void }) {
  const [pricingCount, setPricingCount] = useState(0)
  const [refreshKey, setRefreshKey] = useState(0)

  const loadPricingCount = useCallback(async () => {
    try {
      const routing = await api.getRouting()
      setPricingCount(routing.settings.pricing.length)
    } catch {
      // UsageStatsPanel surfaces its own load error if backend is unreachable.
    }
  }, [])

  useEffect(() => {
    void loadPricingCount()
  }, [loadPricingCount])

  return (
    <div>
      <PageHeader
        eyebrow="工作台"
        title="用量统计"
        description="按时间范围、服务商和模型查看 /v1 网关的 Token 构成、缓存命中率、费用估算与响应性能。"
        actions={
          <>
            <Button variant="secondary" size="sm" icon={<Gauge className="h-3.5 w-3.5" />} onClick={onOpenPricing}>
              模型单价（{pricingCount}）
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw className="h-3.5 w-3.5" />}
              onClick={() => {
                void loadPricingCount()
                setRefreshKey((value) => value + 1)
              }}
            >
              刷新
            </Button>
          </>
        }
      />

      <UsageStatsPanel pricingCount={pricingCount} refreshKey={refreshKey} />
    </div>
  )
}
