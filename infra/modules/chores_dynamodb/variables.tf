variable "environment" {
  type = string
}

variable "families_table_name" {
  type    = string
  default = "chores_families"
}

variable "kids_table_name" {
  type    = string
  default = "chores_kids"
}

variable "chores_table_name" {
  type    = string
  default = "chores_chores"
}

variable "instances_table_name" {
  type    = string
  default = "chores_instances"
}
