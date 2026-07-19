import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './table';

function SampleTable() {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Nome</TableHead>
          <TableHead>Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow>
          <TableCell>Campanha A</TableCell>
          <TableCell>Ativa</TableCell>
        </TableRow>
        <TableRow data-state="selected">
          <TableCell>Campanha B</TableCell>
          <TableCell>Pausada</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );
}

describe('Table', () => {
  it('renders semantic table with column headers and rows', () => {
    render(<SampleTable />);
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getAllByRole('columnheader')).toHaveLength(2);
    expect(screen.getByRole('cell', { name: 'Campanha A' })).toBeInTheDocument();
  });

  it('has no accessibility violations', async () => {
    const { container } = render(<SampleTable />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
