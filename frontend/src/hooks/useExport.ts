/**
 * Export Hooks
 * 
 * React Query hooks for managing graph exports.
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState, useEffect } from 'react'
import { calendarStamp } from '@althistory/calendar'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { apiClient, type TransferProgress } from '@/services/api'
import {
  ExportJob,
  CreateExportJobRequest,
  AlthistoryExport,
  ExportFilters,
  ExportFormat,
} from '@/types'

// Query keys
export const exportKeys = {
  all: ['export'] as const,
  jobs: () => [...exportKeys.all, 'jobs'] as const,
  jobsList: (filters?: { status?: string }) => [...exportKeys.jobs(), filters] as const,
  job: (id: string) => [...exportKeys.jobs(), id] as const,
  stats: () => [...exportKeys.all, 'stats'] as const,
  /** `calendar` names the graph's calendars: a change of them can move its dates in or out of a range. */
  count: (graphId: string, filters: ExportFilters | 'all' | null, calendar: string) =>
    [...exportKeys.all, 'count', graphId, filters, calendar] as const,
}

/**
 * Hook to list export jobs
 */
export function useExportJobs(options?: { status?: string; limit?: number; offset?: number }) {
  return useQuery({
    queryKey: exportKeys.jobsList({ status: options?.status }),
    queryFn: () => apiClient.export.getJobs(options),
    refetchInterval: (query) => {
      // Auto-refresh if there are pending/processing jobs
      const data = query.state.data as ExportJob[] | undefined
      const hasActiveJobs = data?.some(job => 
        job.status === 'pending' || job.status === 'processing'
      )
      return hasActiveJobs ? 3000 : false // Poll every 3 seconds if active jobs
    },
  })
}

/**
 * Hook to get a single export job with polling for active jobs
 */
export function useExportJob(jobId: string | null | undefined) {
  const queryClient = useQueryClient()
  const job = useQuery({
    queryKey: exportKeys.job(jobId!),
    queryFn: () => apiClient.export.getJob(jobId!),
    enabled: !!jobId,
    refetchInterval: (query) => {
      const data = query.state.data as ExportJob | undefined
      // One not read yet, or not once because the server was busy, is asked for again.
      const isActive = !data || data.status === 'pending' || data.status === 'processing'
      return isActive ? 2000 : false // Poll every 2 seconds while active
    },
  })
  // The list and its counts were read while it ran, and may have stopped asking.
  const status = job.data?.status
  const ended = status !== undefined && status !== 'pending' && status !== 'processing'
  useEffect(() => {
    if (!ended) return
    void queryClient.invalidateQueries({ queryKey: exportKeys.jobs() })
    void queryClient.invalidateQueries({ queryKey: exportKeys.stats() })
  }, [ended, jobId, queryClient])
  return job
}

/**
 * Hook to get export statistics
 */
export function useExportStats() {
  return useQuery({
    queryKey: exportKeys.stats(),
    queryFn: () => apiClient.export.getStats(),
    staleTime: 60000, // 1 minute
  })
}

/**
 * Hook to create an export job
 */
export function useCreateExportJob() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: CreateExportJobRequest) => apiClient.export.createJob(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: exportKeys.jobs() })
      queryClient.invalidateQueries({ queryKey: exportKeys.stats() })
    },
  })
}

/**
 * Hook to cancel an export job
 */
export function useCancelExportJob() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (jobId: string) => apiClient.export.cancelJob(jobId),
    onSuccess: (_, jobId) => {
      queryClient.invalidateQueries({ queryKey: exportKeys.job(jobId) })
      queryClient.invalidateQueries({ queryKey: exportKeys.jobs() })
      queryClient.invalidateQueries({ queryKey: exportKeys.stats() })
    },
  })
}

/**
 * Hook to download an export file
 */
export function useDownloadExport() {
  // How far the download under way is; null when there is none, or nothing of it has come.
  const [progress, setProgress] = useState<TransferProgress | null>(null)
  const download = useMutation({
    mutationFn: async ({ jobId, filename }: { jobId: string; filename?: string }) => {
      const blob = await apiClient.export.downloadJob(jobId, setProgress).finally(() => setProgress(null))
      
      // Create download link
      const url = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename || `export_${jobId}.json`
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      window.URL.revokeObjectURL(url)
      
      return blob
    },
  })
  return { ...download, progress }
}

/**
 * Hook for synchronous export (small graphs)
 */
export function useSyncExport() {
  return useMutation({
    mutationFn: (data: CreateExportJobRequest) => apiClient.export.exportSync(data),
  })
}

/** The same, as a document to read. */
export function useSyncDocument() {
  return useMutation({
    mutationFn: (data: Parameters<typeof apiClient.export.documentSync>[0]) => apiClient.export.documentSync(data),
  })
}

/**
 * How many records an export of these events, or of the whole graph (`'all'`),
 * would hold; asks nothing for null. Always asked again: the graph may have
 * changed since.
 */
export function useExportCount(graphId: string | null, filters: ExportFilters | 'all' | null) {
  const calendar = calendarStamp(useWorldCalendarStore(({ set }) => set))
  return useQuery({
    queryKey: exportKeys.count(graphId ?? '', filters, calendar),
    queryFn: ({ signal }) => 
      apiClient.export.count(filters === 'all' ? { graphId: graphId!, scope: 'full' } : { graphId: graphId!, scope: 'filtered', filters: filters! }, signal),
    enabled: graphId !== null && filters !== null,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
}

/**
 * Hook to validate an export file
 */
export function useValidateExport() {
  return useMutation({
    mutationFn: (exportData: AlthistoryExport) => apiClient.export.validate(exportData),
  })
}

/**
 * Combined hook for export management
 */
export function useExportManagement(graphId?: string) {
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  
  const {
    data: jobs,
    isLoading: isLoadingJobs,
    error: jobsError,
    refetch: refetchJobs,
    isFetching: isFetchingJobs,
  } = useExportJobs()
  const { data: activeJob, isLoading: isLoadingJob } = useExportJob(activeJobId)
  const { data: stats } = useExportStats()
  
  const createJob = useCreateExportJob()
  const cancelJob = useCancelExportJob()
  const downloadExport = useDownloadExport()
  const { mutateAsync: download } = downloadExport
  const syncExport = useSyncExport()
  const syncDocument = useSyncDocument()
  const validateExport = useValidateExport()

  // Handle export creation
  const handleCreateExport = useCallback(async (options: {
    scope: 'full' | 'filtered'
    filters?: ExportFilters
    includeProvenance?: boolean
    format?: ExportFormat
  }) => {
    if (!graphId) {
      throw new Error('No graph selected')
    }
    
    const result = await createJob.mutateAsync({
      graphId,
      scope: options.scope,
      filters: options.filters,
      includeProvenance: options.includeProvenance,
      ...(options.format && options.format !== 'json' ? { format: options.format } : {}),
    })
    
    setActiveJobId(result.jobId)
    return result
  }, [graphId, createJob])

  // Handle sync export for small graphs
  const handleSyncExport = useCallback(async (options: {
    scope: 'full' | 'filtered'
    filters?: ExportFilters
    includeProvenance?: boolean
  }) => {
    if (!graphId) {
      throw new Error('No graph selected')
    }
    
    return syncExport.mutateAsync({
      graphId,
      scope: options.scope,
      filters: options.filters,
      includeProvenance: options.includeProvenance,
    })
  }, [graphId, syncExport])

  /** The whole graph as a document to read, in one request. */
  const { mutateAsync: readDocument } = syncDocument
  const handleSyncDocument = useCallback(async (format: Exclude<ExportFormat, 'json'>) => {
    if (!graphId) {
      throw new Error('No graph selected')
    }

    return readDocument({ graphId, scope: 'full', format })
  }, [graphId, readDocument])

  // Handle download
  const handleDownload = useCallback(async (jobId: string, filename?: string) => {
    return download({ jobId, filename })
  }, [download])

  // Handle cancel
  const handleCancel = useCallback(async (jobId: string) => {
    await cancelJob.mutateAsync(jobId)
    if (activeJobId === jobId) {
      setActiveJobId(null)
    }
  }, [cancelJob, activeJobId])

  // Handle file validation
  const handleValidate = useCallback(async (exportData: AlthistoryExport) => {
    return validateExport.mutateAsync(exportData)
  }, [validateExport])

  // Clear active job when it completes or fails
  const jobStatus = activeJob?.status
  useEffect(() => {
    if (jobStatus === 'failed' || jobStatus === 'cancelled') {
      // Keep showing for a moment before clearing
      const timer = setTimeout(() => {
        setActiveJobId(null)
      }, 5000)
      return () => clearTimeout(timer)
    }
  }, [jobStatus])

  return {
    // State
    jobs: jobs || [],
    activeJob,
    activeJobId,
    stats: stats?.export,
    
    // Loading states
    isLoading: isLoadingJobs || isLoadingJob,
    /** Why the earlier exports could not be listed, when they could not. */
    jobsError: jobs === undefined ? jobsError : null,
    reloadJobs: refetchJobs as () => unknown,
    isReloadingJobs: isFetchingJobs,
    isCreating: createJob.isPending,
    isDownloading: downloadExport.isPending,
    downloadProgress: downloadExport.progress,
    isCancelling: cancelJob.isPending,
    isValidating: validateExport.isPending,
    isSyncExporting: syncExport.isPending || syncDocument.isPending,
    
    // Actions
    createExport: handleCreateExport,
    syncExport: handleSyncExport,
    syncDocument: handleSyncDocument,
    downloadExport: handleDownload,
    cancelExport: handleCancel,
    validateExport: handleValidate,
    setActiveJobId,
    
    // Helpers
    hasActiveJobs: jobs?.some(j => j.status === 'pending' || j.status === 'processing') || false,
    completedJobs: jobs?.filter(j => j.status === 'completed') || [],
    failedJobs: jobs?.filter(j => j.status === 'failed') || [],
  }
}
