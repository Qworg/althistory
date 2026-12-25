import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ImportUploadStep } from './ImportUploadStep'
import { AlthistoryExport } from '@/types'

/**
 * Test FileReader.
 *
 * The component drives a real `new FileReader()` and reads the file through the
 * `load` event (`event.target.result`). The stub therefore subclasses the DOM
 * FileReader so it *is* a FileReader for every consumer, and finishes a read the
 * way a browser does: by dispatching a `load` ProgressEvent on itself, with
 * `result` set. Tests call `complete()` to supply the file contents.
 */
class FileReaderStub extends FileReader {
  /** Every instance the component constructed, oldest first. */
  static instances: FileReaderStub[] = []

  constructor() {
    super()
    FileReaderStub.instances.push(this)
  }

  /** Contents come from `complete()` in the test, not from the Blob. */
  override readAsText(): void {}

  /** Complete the pending read as a browser would. */
  complete(content: string): void {
    Object.defineProperty(this, 'result', { value: content, configurable: true })
    this.dispatchEvent(new ProgressEvent('load'))
  }
}

/** Installs the stub for the current test; restored by `vi.unstubAllGlobals()`. */
const stubFileReader = (): void => {
  vi.stubGlobal('FileReader', FileReaderStub)
}

/** The FileReader the component built for the file it was just given. */
const lastFileReader = (): FileReaderStub => {
  const reader = FileReaderStub.instances[FileReaderStub.instances.length - 1]
  if (!reader) {
    throw new Error('ImportUploadStep did not construct a FileReader')
  }
  return reader
}

// Valid export data for testing. The metadata mirrors the format the export
// service actually produces (see ExportService.ExportMetadata): graphId,
// graphName, exportedAt, sourceVersion, graphVersion and checksum.
const validExportData: AlthistoryExport = {
  version: '1.0',
  metadata: {
    graphId: 'graph-1',
    graphName: 'Test Graph',
    description: 'Export fixture for ImportUploadStep tests',
    exportedAt: '2024-01-15T10:00:00Z',
    sourceVersion: '1.0.0',
    graphVersion: 1,
    checksum: '',
  },
  data: {
    events: [],
    arcs: [],
    causalRelationships: [],
    inferredPressures: [],
  },
}

describe('ImportUploadStep', () => {
  const user = userEvent.setup()
  const mockOnUpload = vi.fn()
  const mockOnError = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    FileReaderStub.instances = []
  })

  afterEach(() => {
    // Undo vi.stubGlobal('FileReader', ...) even if a test threw mid-way.
    vi.unstubAllGlobals()
  })

  const renderComponent = (props = {}) => {
    return render(
      <ImportUploadStep
        onUpload={mockOnUpload}
        onError={mockOnError}
        {...props}
      />
    )
  }

  describe('Initial Render', () => {
    it('should render upload instructions', () => {
      renderComponent()
      
      expect(screen.getByText(/Choose an althistory export file/)).toBeInTheDocument()
    })

    it('should render file drop zone', () => {
      renderComponent()
      
      expect(screen.getByText('Click to browse')).toBeInTheDocument()
      expect(screen.getByText(/or drag and drop/)).toBeInTheDocument()
      expect(screen.getByText('JSON files only')).toBeInTheDocument()
    })

    it('should render JSON textarea', () => {
      renderComponent()
      
      expect(screen.getByLabelText('Export file contents')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Check pasted file' })).toBeInTheDocument()
    })

    it('should disable check button when textarea is empty', () => {
      renderComponent()
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      expect(parseButton).toBeDisabled()
    })
  })

  describe('JSON Paste Input', () => {
    it('should enable check button when textarea has content', async () => {
      renderComponent()
      
      const textarea = screen.getByLabelText('Export file contents')
      // Use fireEvent for faster and more reliable input
      fireEvent.change(textarea, { target: { value: '{"test": true}' } })
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      expect(parseButton).not.toBeDisabled()
    })

    it('should call onUpload with valid JSON', async () => {
      renderComponent()
      
      const textarea = screen.getByLabelText('Export file contents')
      fireEvent.change(textarea, { target: { value: JSON.stringify(validExportData) } })
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      await user.click(parseButton)
      
      expect(mockOnUpload).toHaveBeenCalledWith(validExportData)
      expect(mockOnError).not.toHaveBeenCalled()
    })

    it('should accept a version 1.1 export holding a date beyond a Date\'s range', async () => {
      renderComponent()

      const deep = {
        ...validExportData,
        version: '1.1',
        data: {
          ...validExportData.data,
          events: [{ id: 'e1', timestamp: '-499999-03-15T00:00:00.000Z' }, { id: 'e2', timestamp: '+300000-01-01T00:00:00.000Z' }],
        },
      }
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(deep) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))

      expect(mockOnError).not.toHaveBeenCalled()
      expect(mockOnUpload).toHaveBeenCalledWith(deep)
    })

    it('should call onError with invalid JSON syntax', async () => {
      renderComponent()
      
      const textarea = screen.getByLabelText('Export file contents')
      fireEvent.change(textarea, { target: { value: '{invalid json' } })
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      await user.click(parseButton)
      
      expect(mockOnError).toHaveBeenCalledWith('The pasted text is not JSON. Paste the whole of a file made with Graph › Export.')
      expect(mockOnUpload).not.toHaveBeenCalled()
    })

    it.each([
      ['bad2.json', 'not json { ', 'bad2.json is not a JSON file. Choose a file made with Graph › Export.'],
      ['cut.json', '{"version": "1.0", "data": {', 'cut.json is damaged or cut off, and cannot be read. Export the graph again with Graph › Export.'],
    ])('says what is wrong with a file that is not JSON, without the parser’s words: %s (#185)', async (name, text, said) => {
      const { container } = renderComponent()
      await user.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, new File([text], name, { type: 'application/json' }))
      await waitFor(() => expect(mockOnError).toHaveBeenCalledWith(said))
    })

    it('should call onError when JSON is not an object', async () => {
      renderComponent()
      
      const textarea = screen.getByLabelText('Export file contents')
      fireEvent.change(textarea, { target: { value: '"just a string"' } })
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      await user.click(parseButton)
      
      expect(mockOnError).toHaveBeenCalledWith('This isn’t an althistory export: the file holds no JSON object.')
    })

    it('should call onError when version is incorrect', async () => {
      renderComponent()
      
      const invalidData = { ...validExportData, version: '2.0' }
      const textarea = screen.getByLabelText('Export file contents')
      fireEvent.change(textarea, { target: { value: JSON.stringify(invalidData) } })
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      await user.click(parseButton)
      
      expect(mockOnError).toHaveBeenCalledWith('This export is format version 2.0; this version of althistory reads versions 1.0 and 1.1.')
    })

    it.each([
      ['a package.json', { name: 'some-app', version: '1.4.0', dependencies: {} }, '"metadata" and no "data" section'],
      ['one whose version is one of ours', { version: '1.0', items: [] }, '"metadata" and no "data" section'],
      ['one with data of its own', { version: '3.1.0', data: [] }, '"metadata" section'],
    ])('takes %s for no export, not for one of another version (#185)', async (_what, content, lacks) => {
      renderComponent()
      fireEvent.change(screen.getByLabelText('Export file contents'), { target: { value: JSON.stringify(content) } })
      await user.click(screen.getByRole('button', { name: 'Check pasted file' }))
      expect(mockOnError).toHaveBeenCalledWith(
        `This isn’t an althistory export: it has no ${lacks}. Export a graph from althistory (Graph › Export) and import that file.`
      )
      expect(mockOnUpload).not.toHaveBeenCalled()
    })

    it('should call onError when metadata is missing', async () => {
      renderComponent()
      
      const invalidData = { version: '1.0', data: {} }
      const textarea = screen.getByLabelText('Export file contents')
      fireEvent.change(textarea, { target: { value: JSON.stringify(invalidData) } })
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      await user.click(parseButton)
      
      expect(mockOnError).toHaveBeenCalledWith('This export is incomplete: it has no "metadata" or no "data" section.')
    })

    it('should call onError when data is missing', async () => {
      renderComponent()
      
      const invalidData = { version: '1.0', metadata: {} }
      const textarea = screen.getByLabelText('Export file contents')
      fireEvent.change(textarea, { target: { value: JSON.stringify(invalidData) } })
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      await user.click(parseButton)
      
      expect(mockOnError).toHaveBeenCalledWith('This export is incomplete: it has no "metadata" or no "data" section.')
    })

    it('should disable button when input is only whitespace', () => {
      renderComponent()
      
      const textarea = screen.getByLabelText('Export file contents')
      fireEvent.change(textarea, { target: { value: '   ' } }) // whitespace only
      
      const parseButton = screen.getByRole('button', { name: 'Check pasted file' })
      // Button should be disabled because trimmed value is empty
      expect(parseButton).toBeDisabled()
    })
  })

  describe('File Upload', () => {
    it('should handle file input change with valid file', async () => {
      renderComponent()
      
      const fileContent = JSON.stringify(validExportData)
      const file = new File([fileContent], 'test.json', { type: 'application/json' })
      
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      expect(fileInput).toBeTruthy()
      
      // Mock FileReader
      stubFileReader()

      fireEvent.change(fileInput, { target: { files: [file] } })
      
      // Complete the read
      lastFileReader().complete(fileContent)
      
      await waitFor(() => {
        expect(mockOnUpload).toHaveBeenCalledWith(validExportData)
      })
    })

    it('should show selected file name after upload', async () => {
      renderComponent()
      
      const fileContent = JSON.stringify(validExportData)
      const file = new File([fileContent], 'my-export.json', { type: 'application/json' })
      
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      
      // Mock FileReader
      stubFileReader()
      
      fireEvent.change(fileInput, { target: { files: [file] } })
      
      await waitFor(() => {
        expect(screen.getByText(/Selected:/)).toBeInTheDocument()
        expect(screen.getByText('my-export.json')).toBeInTheDocument()
      })
    })
  })

  describe('a file that turns out to be wrong (#100)', () => {
    it('can be replaced: the browse button stays, and the same file can be picked again', async () => {
      renderComponent()
      stubFileReader()
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      const bad = new File(['not json'], 'bad.json', { type: 'application/json' })
      fireEvent.change(fileInput, { target: { files: [bad] } })
      lastFileReader().complete('not json')

      await waitFor(() => expect(mockOnError).toHaveBeenCalled())
      expect(screen.getByText('bad.json')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Choose another file' })).toBeEnabled()
      // Cleared, so choosing the same (fixed) file again fires a change.
      expect(fileInput.value).toBe('')
    })
  })

  describe('Drag and Drop', () => {
    it('should highlight drop zone on drag enter', () => {
      renderComponent()
      
      const dropZone = screen.getByText('Click to browse').closest('div')?.parentElement
      expect(dropZone).toBeTruthy()
      
      fireEvent.dragEnter(dropZone!)
      
      expect(dropZone).toHaveClass('border-baseline')
      // A theme tint: text on bg-blue-50 was near-invisible in dark mode (#102).
      expect(dropZone).toHaveClass('bg-baseline/10')
    })

    it('should remove highlight on drag leave', () => {
      renderComponent()
      
      const dropZone = screen.getByText('Click to browse').closest('div')?.parentElement
      expect(dropZone).toBeTruthy()
      
      fireEvent.dragEnter(dropZone!)
      fireEvent.dragLeave(dropZone!)
      
      expect(dropZone).toHaveClass('border-line')
    })

    it('should reject non-JSON files on drop', async () => {
      renderComponent()
      
      const dropZone = screen.getByText('Click to browse').closest('div')?.parentElement
      expect(dropZone).toBeTruthy()
      
      const file = new File(['test content'], 'test.txt', { type: 'text/plain' })
      
      fireEvent.drop(dropZone!, {
        dataTransfer: { files: [file] },
      })
      
      expect(mockOnError).toHaveBeenCalledWith('Only .json files can be imported. Choose an althistory export file.')
    })

    it('should process JSON file on drop', async () => {
      renderComponent()
      
      const dropZone = screen.getByText('Click to browse').closest('div')?.parentElement
      expect(dropZone).toBeTruthy()
      
      const fileContent = JSON.stringify(validExportData)
      const file = new File([fileContent], 'test.json', { type: 'application/json' })
      
      // Mock FileReader
      stubFileReader()
      
      fireEvent.drop(dropZone!, {
        dataTransfer: { files: [file] },
      })
      
      // Complete the read
      lastFileReader().complete(fileContent)
      
      await waitFor(() => {
        expect(mockOnUpload).toHaveBeenCalledWith(validExportData)
      })
    })
  })

  describe('Loading State', () => {
    it('should disable all inputs when loading', () => {
      renderComponent({ isLoading: true })
      
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      const textarea = screen.getByLabelText('Export file contents')
      const browseButton = screen.getByText('Click to browse')
      
      expect(fileInput).toBeDisabled()
      expect(textarea).toBeDisabled()
      expect(browseButton).toBeDisabled()
    })

    it('should show processing text on button when loading', () => {
      renderComponent({ isLoading: true })
      
      expect(screen.getByRole('button', { name: 'Checking…' })).toBeInTheDocument()
    })

    it('should apply opacity to drop zone when loading', () => {
      renderComponent({ isLoading: true })
      
      // The drop zone carries the loading state as an opacity class
      const container = document.querySelector('.opacity-50')
      expect(container).toBeTruthy()
    })
  })

  describe('Browse Button', () => {
    it('should trigger file input click when browse button is clicked', async () => {
      renderComponent()
      
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      const clickSpy = vi.spyOn(fileInput, 'click')
      
      const browseButton = screen.getByText('Click to browse')
      await user.click(browseButton)
      
      expect(clickSpy).toHaveBeenCalled()
    })
  })
})
