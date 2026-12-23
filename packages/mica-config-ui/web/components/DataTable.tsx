import { forwardRef, useEffect, useMemo, useState } from 'react';
import type { HTMLAttributes, KeyboardEvent, ReactNode, TableHTMLAttributes } from 'react';
import Table from '@arco-design/web-react/es/Table';
import '../arco-settings.css';
import { pageRangeLabel, pageWindow } from './dataTableModel.js';

export type DataTableSort = { key: string; desc: boolean };

export type DataTableColumn = {
  key: string;
  label: string;
  narrowLabel?: string;
  width?: string;
  align?: 'left' | 'center' | 'right';
  sortable?: boolean;
  narrow?: 'secondary' | 'tertiary';
  className?: string;
};

export type DataTableProps<T> = {
  ariaLabel?: string;
  columns: DataTableColumn[];
  /** 已排好序的全部行；只为可见行生成单元格。 */
  rows: T[];
  rowKey(row: T, index: number): string;
  renderCells(row: T): ReactNode[];
  onRow?(row: T): HTMLAttributes<HTMLTableRowElement>;
  sort?: DataTableSort | null;
  onSortChange?(key: string): void;
  /** 0 / 未给表示不分页。 */
  pageSize?: number;
  pageSizeOptions?: number[];
  emptyText?: string;
  /** 插件动态列由内容决定宽度；常规表格按容器退列。 */
  autoWidth?: boolean;
};

/** 外观、排序入口与分页均由 Arco Table 提供；业务只决定排序后的行序（如来源树的组内排序）。 */
export function DataTable<T>({
  ariaLabel,
  columns,
  rows,
  rowKey,
  renderCells,
  onRow,
  sort,
  onSortChange,
  pageSize = 0,
  pageSizeOptions,
  emptyText = '没有数据',
  autoWidth = false,
}: DataTableProps<T>) {
  const [page, setPage] = useState(0);
  const [selectedSize, setSelectedSize] = useState<number>();
  const range = pageWindow(rows.length, page, selectedSize ?? pageSize);
  useEffect(() => setPage(0), [sort?.key, sort?.desc]);

  const data = rows.slice(range.start, range.end).map((row, i) => ({
    key: rowKey(row, range.start + i),
    row,
    cells: renderCells(row),
  }));
  // Arco 2.x 没有把 aria-label 传给内部 table，保留原生标签和 ref，其余结构交给 Arco。
  const components = useMemo(
    () => ({
      table: forwardRef<HTMLTableElement, TableHTMLAttributes<HTMLTableElement>>((props, ref) => (
        <table {...props} ref={ref} aria-label={ariaLabel} />
      )),
    }),
    [ariaLabel],
  );
  return (
    <div className={autoWidth ? 'data-table-auto' : 'data-table-scope'}>
      <Table<(typeof data)[number]>
        className="data-table"
        components={components}
        data={data}
        rowKey="key"
        tableLayoutFixed={!autoWidth}
        border
        hover
        size="mini"
        noDataElement={emptyText}
        onRow={onRow ? (record) => onRow(record.row) : undefined}
        pagination={
          range.pageCount > 1 || pageSizeOptions?.length
            ? {
                total: range.total,
                current: range.page + 1,
                pageSize: range.pageSize,
                sizeOptions: pageSizeOptions,
                sizeCanChange: Boolean(pageSizeOptions?.length),
                simple: true,
                showJumper: false,
                size: 'mini',
                showTotal: () => pageRangeLabel(range),
                onChange: (current, nextSize) => {
                  if (nextSize !== range.pageSize) {
                    setSelectedSize(nextSize);
                    setPage(0);
                  } else setPage(current - 1);
                },
              }
            : false
        }
        onChange={(_, sorter, _filters, { action }) => {
          if (action === 'sort' && !Array.isArray(sorter) && sorter.field != null) {
            onSortChange?.(String(sorter.field));
          }
        }}
        columns={columns.map((column, index) => ({
          key: column.key,
          className: cellClass(column),
          align: column.align,
          headerCellStyle: column.width ? { width: column.width } : undefined,
          sorter: column.sortable,
          sortOrder: sort?.key === column.key ? (sort.desc ? 'descend' : 'ascend') : undefined,
          sortDirections: ['descend', 'ascend', 'descend'],
          onHeaderCell: () => ({
            scope: 'col',
            'aria-sort': sort?.key === column.key ? (sort.desc ? 'descending' : 'ascending') : undefined,
            // Arco 的排序触发区是 div，补足键盘操作。
            ...(column.sortable && {
              tabIndex: 0,
              onKeyDown: (event: KeyboardEvent) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                onSortChange?.(column.key);
              },
            }),
          }),
          render: (_cell, record) => record.cells[index],
          title: column.narrowLabel ? (
            <>
              <span className="data-table-label-wide">{column.label}</span>
              <span className="data-table-label-narrow">{column.narrowLabel}</span>
            </>
          ) : (
            column.label
          ),
        }))}
      />
    </div>
  );
}

function cellClass(column: DataTableColumn): string {
  const classes = ['data-table-cell'];
  if (column.align === 'right') classes.push('is-num');
  if (column.narrow) classes.push(`is-narrow-${column.narrow}`);
  if (column.className) classes.push(column.className);
  return classes.join(' ');
}
