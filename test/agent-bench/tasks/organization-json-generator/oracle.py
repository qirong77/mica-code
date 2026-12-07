#!/usr/bin/env python3
import csv
import json
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path


def read_csv(path: Path) -> list[dict[str, str]]:
    with path.open(newline="", encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: oracle.py <task-directory>", file=sys.stderr)
        return 2
    root = Path(sys.argv[1])
    departments = read_csv(root / "departments.csv")
    employees = read_csv(root / "employees.csv")
    projects = read_csv(root / "projects.csv")

    skills: list[str] = []
    years: list[int] = []
    statuses: list[str] = []
    output_departments: list[dict[str, object]] = []
    for department in departments:
        department_id = department["id"]
        department_employees = []
        for employee in (row for row in employees if row["department_id"] == department_id):
            employee_skills = employee["skills"].split(";")
            skills.extend(employee_skills)
            years.append(int(employee["years_of_service"]))
            department_employees.append(
                {
                    "id": employee["id"],
                    "name": employee["name"],
                    "position": employee["position"],
                    "skills": employee_skills,
                    "years_of_service": int(employee["years_of_service"]),
                }
            )

        department_projects = []
        for project in (row for row in projects if row["department_id"] == department_id):
            statuses.append(project["status"])
            department_projects.append(
                {
                    "name": project["name"],
                    "status": project["status"],
                    "members": project["member_ids"].split(";") if project["member_ids"] else [],
                    "deadline": project["deadline"],
                }
            )
        output_departments.append(
            {
                "id": department_id,
                "name": department["name"],
                "budget": float(department["budget"]),
                "employees": department_employees,
                "projects": department_projects,
            }
        )

    output = {
        "metadata": {
            "version": "1.0",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "generator": "organization-json-generator oracle",
        },
        "organization": {
            "name": "Siu Industries",
            "founded": "2005-06-15",
            "departments": output_departments,
        },
        "statistics": {
            "averageDepartmentBudget": round(
                sum(float(department["budget"]) for department in departments) / len(departments),
                2,
            ),
            "totalEmployees": len(employees),
            "skillDistribution": dict(Counter(skills)),
            "departmentSizes": {
                department["name"]: sum(1 for employee in employees if employee["department_id"] == department["id"])
                for department in departments
            },
            "projectStatusDistribution": dict(Counter(statuses)),
            "averageYearsOfService": round(sum(years) / len(years), 2),
        },
    }
    (root / "organization.json").write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
    print(f"Generated {root / 'organization.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

