export interface IJobQueryFilters {
  searchTerm?: string;
  search?: string;
  q?: string;
  category?: string;
  categoryId?: string;
  jobType?: string;
  education?: string;
  deadlineFilter?: string;
  deadline?: string;
  publishedFilter?: string;
  publishedAt?: string;
  statusFilter?: string;
  onlyUrgent?: boolean | string;
  organization?: string;
  district?: string;
  calcAge?: number | string;
  calcEducation?: string;
  isFeatured?: boolean;
  closingSoon?: boolean | string;
  page?: number;
  limit?: number;
}
