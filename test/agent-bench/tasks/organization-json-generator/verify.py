#!/usr/bin/env python3
import csv
import json
import sys
from collections import Counter
from datetime import date, datetime
from pathlib import Path


class VerificationError(Exception):
    pass


def require(condition: bool, message: str) -> None:
    if not condition:
        raise VerificationError(message)


def read_csv(path: Path) -> list[dict[str, str]]:
    with path.open(newline="", encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


def parse_date(value: object, label: str) -> str:
    require(isinstance(value, str), f"{label} must be a string")
    try:
        date.fromisoformat(value)
    except ValueError as error:
        raise VerificationError(f"{label} is not an ISO date: {value}") from error
    return value


def verify(root: Path) -> None:
    output_path = root / "organization.json"
    require(output_path.is_file(), "organization.json does not exist")
    try:
        data = json.loads(output_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise VerificationError(f"organization.json is not valid JSON: {error}") from error
    require(isinstance(data, dict), "JSON root must be an object")

    metadata = data.get("metadata")
    require(isinstance(metadata, dict), "metadata must be an object")
    require(isinstance(metadata.get("version"), str) and metadata["version"], "metadata.version is required")
    require(isinstance(metadata.get("generator"), str) and metadata["generator"], "metadata.generator is required")
    timestamp = metadata.get("timestamp")
    require(isinstance(timestamp, str), "metadata.timestamp must be a string")
    try:
        datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    except ValueError as error:
        raise VerificationError("metadata.timestamp must be an ISO date-time") from error

    organization = data.get("organization")
    require(isinstance(organization, dict), "organization must be an object")
    require(organization.get("name") == "Siu Industries", "organization.name must be Siu Industries")
    require(parse_date(organization.get("founded"), "organization.founded") == "2005-06-15", "incorrect founded date")

    departments_input = read_csv(root / "departments.csv")
    employees_input = read_csv(root / "employees.csv")
    projects_input = read_csv(root / "projects.csv")

    expected_departments = {row["id"]: row for row in departments_input}
    expected_employees = {row["id"]: row for row in employees_input}
    departments_output = organization.get("departments")
    require(isinstance(departments_output, list), "organization.departments must be an array")
    require(len(departments_output) == len(expected_departments), "department count is incorrect")
    actual_department_ids = [department.get("id") for department in departments_output]
    require(len(set(actual_department_ids)) == len(actual_department_ids), "department IDs must be unique")
    require(set(actual_department_ids) == set(expected_departments), "department IDs do not match the CSV")

    seen_employees: set[str] = set()
    seen_projects: set[str] = set()
    all_skills: list[str] = []
    all_years: list[int] = []
    statuses: list[str] = []

    for department in departments_output:
        dept_id = department["id"]
        source = expected_departments[dept_id]
        require(department.get("name") == source["name"], f"department {dept_id} has the wrong name")
        try:
            budget = float(department.get("budget"))
        except (TypeError, ValueError) as error:
            raise VerificationError(f"department {dept_id} has an invalid budget") from error
        require(budget == float(source["budget"]), f"department {dept_id} has the wrong budget")

        employees_output = department.get("employees")
        require(isinstance(employees_output, list), f"department {dept_id}.employees must be an array")
        expected_for_department = {row["id"] for row in employees_input if row["department_id"] == dept_id}
        require(
            {employee.get("id") for employee in employees_output} == expected_for_department,
            f"department {dept_id} employee membership is incorrect",
        )
        for employee in employees_output:
            employee_id = employee["id"]
            require(employee_id not in seen_employees, f"employee {employee_id} appears more than once")
            seen_employees.add(employee_id)
            source_employee = expected_employees[employee_id]
            for key in ("name", "position"):
                require(employee.get(key) == source_employee[key], f"employee {employee_id} has the wrong {key}")
            expected_skills = source_employee["skills"].split(";")
            require(employee.get("skills") == expected_skills, f"employee {employee_id} has the wrong skills")
            require(
                employee.get("years_of_service") == int(source_employee["years_of_service"]),
                f"employee {employee_id} has the wrong years_of_service",
            )
            all_skills.extend(expected_skills)
            all_years.append(int(source_employee["years_of_service"]))

        projects_output = department.get("projects")
        require(isinstance(projects_output, list), f"department {dept_id}.projects must be an array")
        expected_for_department = {
            row["name"]: row for row in projects_input if row["department_id"] == dept_id
        }
        require(
            {project.get("name") for project in projects_output} == set(expected_for_department),
            f"department {dept_id} project membership is incorrect",
        )
        for project in projects_output:
            project_name = project["name"]
            require(project_name not in seen_projects, f"project {project_name} appears more than once")
            seen_projects.add(project_name)
            source_project = expected_for_department[project_name]
            require(project.get("status") == source_project["status"], f"project {project_name} has the wrong status")
            members = source_project["member_ids"].split(";") if source_project["member_ids"] else []
            require(project.get("members") == members, f"project {project_name} has the wrong members")
            require(
                parse_date(project.get("deadline"), f"project {project_name}.deadline")
                == source_project["deadline"],
                f"project {project_name} has the wrong deadline",
            )
            statuses.append(source_project["status"])

    require(seen_employees == set(expected_employees), "the output does not include every employee")
    require(seen_projects == {row["name"] for row in projects_input}, "the output does not include every project")

    stats = data.get("statistics")
    require(isinstance(stats, dict), "statistics must be an object")
    expected_average_budget = sum(float(row["budget"]) for row in departments_input) / len(departments_input)
    require(
        abs(float(stats.get("averageDepartmentBudget")) - expected_average_budget) < 1e-9,
        "averageDepartmentBudget is incorrect",
    )
    require(stats.get("totalEmployees") == len(employees_input), "totalEmployees is incorrect")
    require(stats.get("skillDistribution") == dict(Counter(all_skills)), "skillDistribution is incorrect")
    expected_sizes = {
        row["name"]: sum(1 for employee in employees_input if employee["department_id"] == row["id"])
        for row in departments_input
    }
    require(stats.get("departmentSizes") == expected_sizes, "departmentSizes is incorrect")
    require(
        stats.get("projectStatusDistribution") == dict(Counter(statuses)),
        "projectStatusDistribution is incorrect",
    )
    require(
        abs(float(stats.get("averageYearsOfService")) - (sum(all_years) / len(all_years))) < 1e-9,
        "averageYearsOfService is incorrect",
    )


def main() -> int:
    if len(sys.argv) != 2:
        print("FAIL: usage: verify.py <task-directory>")
        return 1
    try:
        verify(Path(sys.argv[1]))
    except (VerificationError, OSError, KeyError, TypeError, ValueError) as error:
        print(f"FAIL: {error}")
        return 1
    print("PASS: organization.json matches the source CSV data and statistics")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

