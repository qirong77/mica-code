Transform the provided `departments.csv`, `employees.csv`, and `projects.csv` files into a file named `organization.json` in the current directory.

Requirements:

1. The output must follow `schema.json`.
2. Use `Siu Industries` and `2005-06-15` for the organization metadata.
3. Preserve every department, employee, project, and employee-to-project relationship from the CSV files.
4. Split semicolon-separated skills and member IDs into arrays.
5. Include statistically correct department budgets, employee counts, skill distribution, department sizes, project status distribution, and average years of service. Key `departmentSizes` by department name.
6. Validate the generated JSON against the supplied schema and data. Do not install third-party packages; Python's standard library is sufficient.

